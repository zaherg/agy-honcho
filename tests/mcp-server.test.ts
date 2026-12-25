import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createMockHonchoServer as createFullMockHonchoServer } from "./helpers/mock-honcho.js";

const PROJECT_ROOT = resolve(import.meta.dir, "..");
const MCP_ENTRYPOINT = join(PROJECT_ROOT, "mcp-server.ts");
const TEST_SECRET = "hch-secret-value-1234567890";

interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

interface MockConclusion {
  id: string;
  content: string;
  observer_id: string;
  observed_id: string;
  session_id: string | null;
  level: "explicit" | "deductive" | "inductive" | "contradiction";
  created_at: string;
}

interface MockMessage {
  id: string;
  content: string;
  peer_id: string;
  session_id: string;
  workspace_id: string;
  metadata: Record<string, unknown>;
  created_at: string;
  token_count: number;
}

function createMockHonchoServer() {
  const requests: RecordedRequest[] = [];
  const conclusions: MockConclusion[] = [
    {
      id: "conc-derived-1",
      content: "User prefers TypeScript and strict validation across projects.",
      observer_id: "test-user",
      observed_id: "test-user",
      session_id: null,
      level: "deductive",
      created_at: "2026-12-24T00:00:00Z",
    },
    {
      id: "conc-derived-long",
      content: `DerivedPrefix-${"D".repeat(700)}-DerivedSuffix`,
      observer_id: "test-user",
      observed_id: "test-user",
      session_id: "repo-alpha",
      level: "inductive",
      created_at: "2026-12-24T00:01:00Z",
    },
    {
      id: "conc-explicit-1",
      content: "Explicit observation that should be filtered out by DERIVED_ONLY.",
      observer_id: "test-user",
      observed_id: "test-user",
      session_id: null,
      level: "explicit",
      created_at: "2026-12-24T00:02:00Z",
    },
  ];
  const messages: MockMessage[] = [
    {
      id: "msg-1",
      content: `MessagePrefix-${"M".repeat(750)}-MessageSuffix`,
      peer_id: "test-user",
      session_id: "repo-alpha",
      workspace_id: "test-ws",
      metadata: {},
      created_at: "2026-12-24T00:03:00Z",
      token_count: 180,
    },
  ];

  let nextConclusionSeq = 1;
  let forceConclusionsUnauthorized: boolean | 401 | 403 = false;
  let chatFault: { status: number; message: string } | null = null;
  const missingSessionSearchIds = new Set<string>();

  const readJsonBody = async (req: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? JSON.parse(raw) : undefined;
  };

  const sendJson = (
    res: ServerResponse,
    status: number,
    payload?: unknown,
  ) => {
    res.statusCode = status;
    if (payload === undefined) {
      res.end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(payload));
  };

  const matchesFilters = (
    item: MockConclusion,
    filters: Record<string, unknown> | undefined,
  ): boolean => {
    if (!filters) return true;
    if (
      typeof filters.observer_id === "string" &&
      item.observer_id !== filters.observer_id
    ) {
      return false;
    }
    if (
      typeof filters.observed_id === "string" &&
      item.observed_id !== filters.observed_id
    ) {
      return false;
    }
    if (
      typeof filters.session_id === "string" &&
      item.session_id !== filters.session_id
    ) {
      return false;
    }
    const levelFilter = filters.level as { in?: string[] } | string | undefined;
    if (typeof levelFilter === "string" && item.level !== levelFilter) {
      return false;
    }
    if (
      levelFilter &&
      typeof levelFilter === "object" &&
      Array.isArray(levelFilter.in) &&
      !levelFilter.in.includes(item.level)
    ) {
      return false;
    }
    return true;
  };

  const server: Server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = parsedUrl.pathname;
    const query: Record<string, string> = {};
    parsedUrl.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    const body = await readJsonBody(req);

    requests.push({
      method,
      path,
      query,
      headers: req.headers,
      body,
    });

    if (method === "POST" && path === "/v3/workspaces") {
      const b = (body ?? {}) as { id?: string };
      sendJson(res, 200, {
        id: b.id ?? "test-ws",
        metadata: {},
        configuration: {},
        created_at: "2026-12-24T00:00:00Z",
      });
      return;
    }

    const peerMatch = path.match(/^\/v3\/workspaces\/([^/]+)\/peers$/);
    if (method === "POST" && peerMatch) {
      const b = (body ?? {}) as { id?: string };
      sendJson(res, 200, {
        id: b.id ?? "test-user",
        workspace_id: peerMatch[1],
        metadata: {},
        configuration: {},
        created_at: "2026-12-24T00:00:00Z",
      });
      return;
    }

    const sessionMatch = path.match(/^\/v3\/workspaces\/([^/]+)\/sessions$/);
    if (method === "POST" && sessionMatch) {
      const b = (body ?? {}) as { id?: string; scopes?: string[] };
      sendJson(res, 200, {
        id: b.id ?? "session-1",
        workspace_id: sessionMatch[1],
        is_active: true,
        metadata: {},
        configuration: {},
        scopes: b.scopes ?? [],
        created_at: "2026-12-24T00:00:00Z",
      });
      return;
    }

    const peerChatMatch = path.match(
      /^\/v3\/workspaces\/([^/]+)\/peers\/([^/]+)\/chat$/,
    );
    if (method === "POST" && peerChatMatch) {
      if (chatFault) {
        sendJson(res, chatFault.status, { detail: chatFault.message });
        return;
      }
      const b = (body ?? {}) as {
        query?: string;
        scope?: string | string[];
        reasoning_level?: string;
        target?: string;
      };
      const scopeLabel = b.scope
        ? ` scope=${JSON.stringify(b.scope)}`
        : "";
      sendJson(res, 200, {
        content: `peer-chat(${peerChatMatch[2]}@${peerChatMatch[1]}, level=${b.reasoning_level ?? "default"}${scopeLabel}): ${b.query ?? ""}`,
      });
      return;
    }

    const wsChatMatch = path.match(/^\/v3\/workspaces\/([^/]+)\/chat$/);
    if (method === "POST" && wsChatMatch) {
      if (chatFault) {
        sendJson(res, chatFault.status, { detail: chatFault.message });
        return;
      }
      const b = (body ?? {}) as {
        query?: string;
        scope?: string | string[];
        reasoning_level?: string;
      };
      const scopeLabel = b.scope
        ? ` scope=${JSON.stringify(b.scope)}`
        : "";
      sendJson(res, 200, {
        content: `workspace-chat(${wsChatMatch[1]}, level=${b.reasoning_level ?? "default"}${scopeLabel}): ${b.query ?? ""}`,
      });
      return;
    }

    const wsSearchMatch = path.match(/^\/v3\/workspaces\/([^/]+)\/search$/);
    if (method === "POST" && wsSearchMatch) {
      const b = (body ?? {}) as { limit?: number };
      const limit = b.limit ?? 10;
      sendJson(res, 200, messages.slice(0, limit));
      return;
    }

    const sessionSearchMatch = path.match(
      /^\/v3\/workspaces\/([^/]+)\/sessions\/([^/]+)\/search$/,
    );
    if (method === "POST" && sessionSearchMatch) {
      if (missingSessionSearchIds.has(sessionSearchMatch[2]!)) {
        sendJson(res, 404, { detail: "Session not found" });
        return;
      }
      const b = (body ?? {}) as { limit?: number };
      const limit = b.limit ?? 10;
      const filtered = messages.filter(
        (m) => m.session_id === sessionSearchMatch[2],
      );
      sendJson(res, 200, filtered.slice(0, limit));
      return;
    }

    const concCreateMatch = path.match(
      /^\/v3\/workspaces\/([^/]+)\/conclusions$/,
    );
    if (method === "POST" && concCreateMatch) {
      const b = (body ?? {}) as {
        conclusions?: Array<{
          content: string;
          observer_id: string;
          observed_id: string;
          session_id: string | null;
        }>;
      };
      const created: MockConclusion[] = (b.conclusions ?? []).map((c) => {
        const item: MockConclusion = {
          id: `conc-created-${nextConclusionSeq++}`,
          content: c.content,
          observer_id: c.observer_id,
          observed_id: c.observed_id,
          session_id: c.session_id ?? null,
          level: "explicit",
          created_at: "2026-12-24T00:05:00Z",
        };
        conclusions.push(item);
        return item;
      });
      sendJson(res, 200, created);
      return;
    }

    const concListMatch = path.match(
      /^\/v3\/workspaces\/([^/]+)\/conclusions\/list$/,
    );
    if (method === "POST" && concListMatch) {
      if (forceConclusionsUnauthorized) {
        sendJson(res, 401, { message: "Scoped key cannot list conclusions" });
        return;
      }
      const b = (body ?? {}) as { filters?: Record<string, unknown> };
      const page = Number(query.page ?? "1");
      const size = Number(query.size ?? "50");
      const matching = conclusions.filter((c) => matchesFilters(c, b.filters));
      const start = (page - 1) * size;
      const items = matching.slice(start, start + size);
      sendJson(res, 200, {
        items,
        total: matching.length,
        page,
        size,
        pages: Math.max(1, Math.ceil(matching.length / size)),
      });
      return;
    }

    const concQueryMatch = path.match(
      /^\/v3\/workspaces\/([^/]+)\/conclusions\/query$/,
    );
    if (method === "POST" && concQueryMatch) {
      if (forceConclusionsUnauthorized) {
        const code =
          typeof forceConclusionsUnauthorized === "number"
            ? forceConclusionsUnauthorized
            : 401;
        sendJson(res, code, { message: "Scoped key cannot query conclusions" });
        return;
      }
      const b = (body ?? {}) as {
        top_k?: number;
        filters?: Record<string, unknown>;
      };
      const topK = b.top_k ?? 10;
      const matching = conclusions.filter((c) => matchesFilters(c, b.filters));
      sendJson(res, 200, matching.slice(0, topK));
      return;
    }

    const queueMatch = path.match(/^\/v3\/workspaces\/([^/]+)\/queue\/status$/);
    if (method === "GET" && queueMatch) {
      sendJson(res, 200, {
        total_work_units: 3,
        completed_work_units: 2,
        in_progress_work_units: 1,
        pending_work_units: 0,
        failed_work_units: 0,
      });
      return;
    }

    const peerCardMatch = path.match(
      /^\/v3\/workspaces\/([^/]+)\/peers\/([^/]+)\/card$/,
    );
    if (method === "GET" && peerCardMatch) {
      sendJson(res, 200, { peer_card: null });
      return;
    }

    const concDeleteMatch = path.match(
      /^\/v3\/workspaces\/([^/]+)\/conclusions\/([^/]+)$/,
    );
    if (method === "DELETE" && concDeleteMatch) {
      const targetId = concDeleteMatch[2];
      const idx = conclusions.findIndex((c) => c.id === targetId);
      if (idx === -1) {
        sendJson(res, 404, { message: `Conclusion ${targetId} not found` });
        return;
      }
      conclusions.splice(idx, 1);
      sendJson(res, 204);
      return;
    }

    sendJson(res, 404, { message: `Unhandled route: ${method} ${path}` });
  });

  return {
    server,
    requests,
    conclusions,
    setConclusionsUnauthorized(value: boolean | 401 | 403) {
      forceConclusionsUnauthorized = value;
    },
    setChatFault(fault: { status: number; message: string } | null) {
      chatFault = fault;
    },
    setMissingSessionSearch(sessionId: string, missing: boolean) {
      if (missing) {
        missingSessionSearchIds.add(sessionId);
      } else {
        missingSessionSearchIds.delete(sessionId);
      }
    },
    start(): Promise<string> {
      return new Promise((resolveStart, rejectStart) => {
        server.once("error", rejectStart);
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          if (!addr || typeof addr === "string") {
            rejectStart(new Error("Unexpected server address"));
            return;
          }
          resolveStart(`http://127.0.0.1:${addr.port}`);
        });
      });
    },
    stop(): Promise<void> {
      return new Promise((resolveStop) => {
        server.close(() => resolveStop());
      });
    },
  };
}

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
        k === "AGY_PROJECT_DIR" ||
        k === "AGY_CONVERSATION_ID" ||
        k === "CONVERSATION_ID" ||
        k === "PLUGIN_DATA"
      ) {
        continue;
      }
      cleanEnv[k] = v;
    }
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) {
        cleanEnv[k] = v;
      }
    }

    this.proc = spawn("bun", [MCP_ENTRYPOINT], {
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
            p.reject(
              new Error(`Non-JSON-RPC line on stdout: ${line} (${String(err)})`),
            );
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
        if (
          parsed.id !== undefined &&
          parsed.id !== null &&
          typeof parsed.id === "number"
        ) {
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
          new Error(
            `MCP server exited unexpectedly with code ${code}; stderr=${this.stderrChunks.join("")}`,
          ),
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
        rejectReq(
          new Error(
            `Timed out waiting for ${method} (id=${id}); stderr=${this.stderrChunks.join("")}`,
          ),
        );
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
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    this.proc.stdin.write(`${payload}\n`);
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
    const res = await this.request("tools/call", {
      name,
      arguments: args,
    });
    expect(res.error).toBeUndefined();
    return res.result as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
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
    node.forEach((item, index) =>
      collectForbiddenSchemaKeys(item, `${path}[${index}]`, found),
    );
    return found;
  }
  const forbidden = new Set(["minimum", "maximum", "maxItems", "minItems"]);
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const nextPath = `${path}.${key}`;
    if (forbidden.has(key)) {
      found.push(nextPath);
    }
    collectForbiddenSchemaKeys(value, nextPath, found);
  }
  return found;
}

describe("agy-honcho stdio MCP server", () => {
  let mock: ReturnType<typeof createMockHonchoServer>;
  let baseUrl = "";
  const tempRoots: string[] = [];
  const activeClients: StdioMcpClient[] = [];

  beforeAll(async () => {
    mock = createMockHonchoServer();
    baseUrl = await mock.start();
  });

  afterEach(async () => {
    mock.setConclusionsUnauthorized(false);
    mock.setChatFault(null);
    mock.requests.length = 0;
    while (activeClients.length > 0) {
      const client = activeClients.pop();
      if (client) await client.close();
    }
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await mock.stop();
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

  function spawnClient(
    sandbox: ReturnType<typeof makeTempSandbox>,
    extraEnv: Record<string, string | undefined> = {},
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
      sandbox.projectDir,
    );
    activeClients.push(client);
    return client;
  }

  test("initialize, tools/list schema hygiene, and annotations", async () => {
    const sandbox = makeTempSandbox();
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );

    const client = spawnClient(sandbox);
    const initRes = await client.initialize();
    const initResult = initRes.result as {
      serverInfo?: { name: string; version: string };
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

    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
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
      const forbiddenKeys = collectForbiddenSchemaKeys(tool.inputSchema);
      expect(forbiddenKeys).toEqual([]);
      expect(tool.annotations).toBeDefined();
      const props = tool.inputSchema.properties as Record<string, { type?: string }> | undefined;
      expect(props?.cwd?.type).toBe("string");
    }

    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.honcho_chat.annotations).toEqual({
      readOnlyHint: true,
      openWorldHint: true,
    });
    expect(byName.honcho_search.annotations).toEqual({
      readOnlyHint: true,
      openWorldHint: true,
    });
    expect(byName.honcho_create_conclusion.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    });
    expect(byName.honcho_list_conclusions.annotations).toEqual({
      readOnlyHint: true,
      openWorldHint: true,
    });
    expect(byName.honcho_query_conclusions.annotations).toEqual({
      readOnlyHint: true,
      openWorldHint: true,
    });
    expect(byName.honcho_delete_conclusion.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(byName.honcho_get_config.annotations).toEqual({
      readOnlyHint: true,
      openWorldHint: false,
    });
    expect(byName.honcho_set_config.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(byName.honcho_setup.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.honcho_status.annotations).toEqual({
      readOnlyHint: true,
      openWorldHint: true,
    });

    for (const line of client.rawStdoutLines) {
      const parsed = JSON.parse(line) as { jsonrpc?: string };
      expect(parsed.jsonrpc).toBe("2.0");
    }
  });

  test("honcho_get_config masks secrets and reports diagnostics", async () => {
    const sandbox = makeTempSandbox();
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );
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
    expect(text).toContain("hch-...7890");

    const parsed = JSON.parse(text) as Record<string, unknown> & {
      workspace: string;
      peerName: string;
      resolvedSessionName: string | null;
      sessionDashboardUrl: string | null;
      auth: { source: string; maskedToken: string };
    };
    expect(parsed.workspace).toBe("test-ws");
    expect(parsed.peerName).toBe("test-user");
    expect(parsed.resolvedSessionName).toBe("repo-alpha");
    expect(parsed.sessionDashboardUrl).toBe(
      `${baseUrl}/workspaces/test-ws/sessions/repo-alpha`,
    );
    expect(parsed.auth.source).toBe("apiKey");
    expect(parsed.auth.maskedToken).toBe("hch-...7890");
    expect(parsed.logging).toBeUndefined();
    expect(parsed.reasoningLevel).toBeUndefined();
  });

  test("honcho_set_config restricts fields, enforces confirm=true on workspace, refuses repo-pinned fields, and preserves sibling hosts.pi", async () => {
    const sandbox = makeTempSandbox();
    const initialConfig = {
      schemaVersion: 2,
      customTopLevel: "keep-me",
      hosts: {
        pi: {
          schemaVersion: 2,
          workspace: "pi-ws",
          peerName: "pi-user",
          apiKey: "pi-secret-key-9999",
        },
        agy: {
          schemaVersion: 2,
          workspace: "test-ws",
          peerName: "test-user",
          aiPeer: "agy",
          baseUrl,
          apiKey: TEST_SECRET,
        },
      },
    };
    writeFileSync(sandbox.configPath, JSON.stringify(initialConfig, null, 2));

    const client = spawnClient(sandbox);
    await client.initialize();

    // Rejects workspace change without confirm: true
    const rejectWs = await client.callTool("honcho_set_config", {
      field: "workspace",
      value: "new-ws",
    });
    expect(rejectWs.isError).toBe(true);
    expect(rejectWs.content[0].text).toContain("Confirmation required");

    // Rejects baseUrl and dashboardUrl via schema validation
    for (const removedField of ["baseUrl", "dashboardUrl"]) {
      const rejected = await client.callTool("honcho_set_config", {
        field: removedField,
        value: "http://127.0.0.1:9999",
        confirm: true,
      });
      expect(rejected.isError).toBe(true);
    }

    // sessionStrategy accepts valid values without confirm and rejects invalid values
    const badStrategy = await client.callTool("honcho_set_config", {
      field: "sessionStrategy",
      value: "directory",
    });
    expect(badStrategy.isError).toBe(true);
    expect(badStrategy.content[0].text).toContain("per-chat, per-repo, per-directory");

    const setStrategy = await client.callTool("honcho_set_config", {
      field: "sessionStrategy",
      value: "per-directory",
    });
    expect(setStrategy.isError).toBeUndefined();
    const afterStrategy = JSON.parse(readFileSync(sandbox.configPath, "utf8"));
    expect(afterStrategy.hosts.agy.sessionStrategy).toBe("per-directory");

    // File must remain unchanged after rejected updates
    const afterReject = JSON.parse(readFileSync(sandbox.configPath, "utf8"));
    expect(afterReject.hosts.agy.workspace).toBe("test-ws");
    expect(afterReject.hosts.agy.baseUrl).toBe(baseUrl);

    // Rejects invalid peerName
    const invalidPeer = await client.callTool("honcho_set_config", {
      field: "peerName",
      value: "bad peer!",
    });
    expect(invalidPeer.isError).toBe(true);

    // Safe field update succeeds without confirm
    const setPeer = await client.callTool("honcho_set_config", {
      field: "peerName",
      value: "updated-user",
    });
    expect(setPeer.isError).toBeUndefined();

    // Dangerous workspace update succeeds with confirm: true
    const setWs = await client.callTool("honcho_set_config", {
      field: "workspace",
      value: "confirmed-ws",
      confirm: true,
    });
    expect(setWs.isError).toBeUndefined();

    const updatedFile = JSON.parse(readFileSync(sandbox.configPath, "utf8"));
    expect(updatedFile.customTopLevel).toBe("keep-me");
    expect(updatedFile.hosts.pi).toEqual(initialConfig.hosts.pi);
    expect(updatedFile.hosts.agy.peerName).toBe("updated-user");
    expect(updatedFile.hosts.agy.workspace).toBe("confirmed-ws");
    expect(updatedFile.hosts.agy.apiKey).toBe(TEST_SECRET);

    // Refuses editing a field pinned by repo-local .honcho/config.json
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
    const refusedPinnedStrategy = await client.callTool("honcho_set_config", {
      field: "sessionStrategy",
      value: "per-chat",
    });
    expect(refusedPinnedStrategy.isError).toBe(true);
    expect(refusedPinnedStrategy.content[0].text).toContain("repo-local config");
    const afterPinned = JSON.parse(readFileSync(sandbox.configPath, "utf8"));
    expect(afterPinned.hosts.agy.workspace).toBe("confirmed-ws");
    expect(afterPinned.hosts.agy.sessionStrategy).toBe("per-directory");
  });

  test("honcho_chat handles global, scoped, workspace, and 10k query clamping", async () => {
    const sandbox = makeTempSandbox();
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );

    const client = spawnClient(sandbox);
    await client.initialize();

    // 1. Global userPeer.chat (default reasoning_level="medium", no target override)
    const globalRes = await client.callTool("honcho_chat", {
      query: "What editor do I prefer?",
    });
    expect(globalRes.isError).toBeUndefined();
    expect(globalRes.content[0].text).toContain("peer-chat(test-user@test-ws");
    expect(globalRes.content[0].text).toContain("level=medium");

    const globalReq = mock.requests.find((r) =>
      r.path.endsWith("/peers/test-user/chat"),
    );
    expect(globalReq).toBeDefined();
    expect((globalReq?.body as Record<string, unknown>).target).toBeUndefined();
    expect((globalReq?.body as Record<string, unknown>).reasoning_level).toBe(
      "medium",
    );

    // 2. Scoped peer.chat (single string + array)
    mock.requests.length = 0;
    const singleScopedRes = await client.callTool("honcho_chat", {
      query: "Single scope check?",
      scope: "repo-alpha",
    });
    expect(singleScopedRes.isError).toBeUndefined();
    const singleScopedReq = mock.requests.find((r) =>
      r.path.endsWith("/peers/test-user/chat"),
    );
    expect((singleScopedReq?.body as Record<string, unknown>).scope).toBe(
      "repo-alpha",
    );

    mock.requests.length = 0;
    const scopedRes = await client.callTool("honcho_chat", {
      query: "Repo conventions?",
      scope: ["repo-alpha", "laptop"],
      reasoning_level: "high",
    });
    expect(scopedRes.isError).toBeUndefined();
    const scopedReq = mock.requests.find((r) =>
      r.path.endsWith("/peers/test-user/chat"),
    );
    expect((scopedReq?.body as Record<string, unknown>).scope).toEqual([
      "repo-alpha",
      "laptop",
    ]);
    expect((scopedReq?.body as Record<string, unknown>).reasoning_level).toBe(
      "high",
    );

    // 3. Workspace dialectic + 10,000 char clamping
    mock.requests.length = 0;
    const hugeQuery = "Q".repeat(12_500);
    const wsRes = await client.callTool("honcho_chat", {
      query: hugeQuery,
      workspace: true,
    });
    expect(wsRes.isError).toBeUndefined();
    expect(wsRes.content[0].text).toContain("workspace-chat(test-ws");

    const wsReq = mock.requests.find((r) => r.path === "/v3/workspaces/test-ws/chat");
    expect(wsReq).toBeDefined();
    expect(
      ((wsReq?.body as Record<string, unknown>).query as string).length,
    ).toBe(10_000);
  });

  test("honcho_search truncates content at 500 chars, clamps limit, applies DERIVED_ONLY, and handles 401/session warnings", async () => {
    const sandbox = makeTempSandbox();
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );

    const client = spawnClient(sandbox);
    await client.initialize();

    // Workspace search with limit > 50 (clamped to 50)
    const searchRes = await client.callTool("honcho_search", {
      query: "TypeScript",
      limit: 120,
    });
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

    const msgSearchReq = mock.requests.find(
      (r) => r.path === "/v3/workspaces/test-ws/search",
    );
    expect((msgSearchReq?.body as { limit?: number }).limit).toBe(50);

    const concQueryReq = mock.requests.find(
      (r) => r.path === "/v3/workspaces/test-ws/conclusions/query",
    );
    expect((concQueryReq?.body as { top_k?: number }).top_k).toBe(50);
    expect(
      (concQueryReq?.body as { filters?: Record<string, unknown> }).filters,
    ).toMatchObject({
      level: { in: ["deductive", "inductive", "contradiction"] },
    });

    // Session scope without active conversationId under per-chat warns cleanly
    const noSessionRes = await client.callTool("honcho_search", {
      query: "TypeScript",
      scope: "session",
    });
    expect(noSessionRes.isError).toBe(true);
    expect(noSessionRes.content[0].text).toContain("no active session ID");

    // 401 and 403 on conclusions query are both treated as empty list rather than crashing
    mock.setConclusionsUnauthorized(true);
    const scoped401Res = await client.callTool("honcho_search", {
      query: "TypeScript",
    });
    expect(scoped401Res.isError).toBeUndefined();
    expect(scoped401Res.content[0].text).toContain("Derived conclusions (0):");
    expect(scoped401Res.content[0].text).toContain("Messages (1):");

    mock.setConclusionsUnauthorized(403);
    const scoped403Res = await client.callTool("honcho_search", {
      query: "TypeScript",
    });
    expect(scoped403Res.isError).toBeUndefined();
    expect(scoped403Res.content[0].text).toContain("Derived conclusions (0):");
    expect(scoped403Res.content[0].text).toContain("Messages (1):");

    // Session scope succeeds when AGY_CONVERSATION_ID provides an active session ID
    mock.setConclusionsUnauthorized(false);
    mock.requests.length = 0;
    const sessionClient = spawnClient(sandbox, {
      AGY_CONVERSATION_ID: "repo-alpha",
    });
    await sessionClient.initialize();
    const sessionSearchRes = await sessionClient.callTool("honcho_search", {
      query: "TypeScript",
      scope: "session",
      limit: 0,
    });
    expect(sessionSearchRes.isError).toBeUndefined();
    expect(sessionSearchRes.content[0].text).toContain("scope=session, limit=1");
    expect(sessionSearchRes.content[0].text).toContain("Messages (1):");
    const sessionSearchReq = mock.requests.find(
      (r) => r.path === "/v3/workspaces/test-ws/sessions/repo-alpha/search",
    );
    expect(sessionSearchReq).toBeDefined();
  });

  test("conclusion lifecycle: create (redacted), list, query, and delete", async () => {
    const sandbox = makeTempSandbox();
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );
    mkdirSync(join(sandbox.projectDir, ".honcho"), { recursive: true });
    writeFileSync(
      join(sandbox.projectDir, ".honcho", "config.json"),
      JSON.stringify({ sessionStrategy: "per-repo" }),
    );

    const client = spawnClient(sandbox);
    await client.initialize();

    // Empty conclusion rejected
    const emptyCreate = await client.callTool("honcho_create_conclusion", {
      content: "   \n  ",
    });
    expect(emptyCreate.isError).toBe(true);

    // Secrets redacted before storing
    const createRes = await client.callTool("honcho_create_conclusion", {
      content: `Prefers key ${TEST_SECRET} and Bearer super-secret-bearer-token and ghp_abcdefghijklmnopqrstuvwxyz123456`,
      session_scoped: true,
    });
    expect(createRes.isError).toBeUndefined();
    expect(createRes.content[0].text).not.toContain(TEST_SECRET);
    expect(createRes.content[0].text).not.toContain("super-secret-bearer-token");
    expect(createRes.content[0].text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
    expect(createRes.content[0].text).toContain("[REDACTED_HONCHO_KEY]");
    expect(createRes.content[0].text).toContain("[REDACTED_GITHUB_TOKEN]");

    const createReq = mock.requests.find(
      (r) => r.path === "/v3/workspaces/test-ws/conclusions",
    );
    const sentConclusions = (
      createReq?.body as {
        conclusions: Array<{ content: string; session_id: string | null }>;
      }
    ).conclusions;
    expect(sentConclusions[0].session_id).toBe("repo-alpha");
    expect(sentConclusions[0].content).not.toContain(TEST_SECRET);

    // List conclusions (clamps page < 1 and size > 50, uses DERIVED_ONLY)
    mock.requests.length = 0;
    const listRes = await client.callTool("honcho_list_conclusions", {
      page: 0,
      size: 200,
    });
    expect(listRes.isError).toBeUndefined();
    expect(listRes.content[0].text).toContain("conc-derived-1");
    expect(listRes.content[0].text).not.toContain("conc-explicit-1");

    const listReq = mock.requests.find(
      (r) => r.path === "/v3/workspaces/test-ws/conclusions/list",
    );
    expect(listReq?.query.page).toBe("1");
    expect(listReq?.query.size).toBe("50");
    expect(
      (listReq?.body as { filters?: Record<string, unknown> }).filters,
    ).toMatchObject({
      level: { in: ["deductive", "inductive", "contradiction"] },
    });

    // Query conclusions (clamps top_k > 50, uses DERIVED_ONLY)
    mock.requests.length = 0;
    const queryRes = await client.callTool("honcho_query_conclusions", {
      query: "TypeScript",
      top_k: 99,
    });
    expect(queryRes.isError).toBeUndefined();
    expect(queryRes.content[0].text).toContain("top_k=50");
    expect(queryRes.content[0].text).toContain("conc-derived-1");
    expect(queryRes.content[0].text).not.toContain("conc-explicit-1");

    // Delete conclusion (rejects unsafe/empty id, deletes valid id)
    mock.requests.length = 0;
    for (const invalidId of [
      "../peers/victim",
      "%2e%2e%2fsessions%2f1",
      "id;foo",
      "foo..bar",
      "id with space",
      "id?x=1",
    ]) {
      const badDelete = await client.callTool("honcho_delete_conclusion", {
        id: invalidId,
      });
      expect(badDelete.isError).toBe(true);
    }
    expect(mock.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);

    const delRes = await client.callTool("honcho_delete_conclusion", {
      id: "conc-derived-1",
    });
    expect(delRes.isError).toBeUndefined();
    expect(delRes.content[0].text).toContain("Deleted conclusion conc-derived-1");
    expect(mock.conclusions.some((c) => c.id === "conc-derived-1")).toBe(false);
  });

  test("unconfigured cloud endpoint and disabled local config behave gracefully", async () => {
    const sandbox = makeTempSandbox();
    // No config file at all -> defaults to https://api.honcho.dev with auth.source = "none"
    const unconfiguredClient = spawnClient(sandbox);
    await unconfiguredClient.initialize();

    const cfgRes = await unconfiguredClient.callTool("honcho_get_config");
    expect(cfgRes.isError).toBeUndefined();
    const cfg = JSON.parse(cfgRes.content[0].text) as {
      isCloud: boolean;
      auth: { source: string; configured: boolean };
    };
    expect(cfg.isCloud).toBe(true);
    expect(cfg.auth.source).toBe("none");
    expect(cfg.auth.configured).toBe(false);

    const chatErr = await unconfiguredClient.callTool("honcho_chat", {
      query: "Hello?",
    });
    expect(chatErr.isError).toBe(true);
    expect(chatErr.content[0].text).toContain("not configured");

    await unconfiguredClient.close();

    // Now write valid self-hosted global config, but disable via repo-local .honcho/config.json
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            baseUrl,
          },
        },
      }),
    );
    mkdirSync(join(sandbox.projectDir, ".honcho"), { recursive: true });
    writeFileSync(
      join(sandbox.projectDir, ".honcho", "config.json"),
      JSON.stringify({ enabled: false }),
    );

    const disabledClient = spawnClient(sandbox);
    await disabledClient.initialize();

    const disabledCfg = await disabledClient.callTool("honcho_get_config");
    expect(disabledCfg.isError).toBeUndefined();
    expect(JSON.parse(disabledCfg.content[0].text).enabled).toBe(false);

    const disabledChat = await disabledClient.callTool("honcho_chat", {
      query: "Hello?",
    });
    expect(disabledChat.isError).toBe(true);
    expect(disabledChat.content[0].text).toContain("disabled");

    // Verify activity log never stores raw secrets
    const logContents = readFileSync(sandbox.logPath, "utf8");
    expect(logContents.length).toBeGreaterThan(0);
    expect(logContents).not.toContain(TEST_SECRET);
  });

  test("handles SIGTERM cleanly with exit code 0 and stdout contains only JSON-RPC", async () => {
    const sandbox = makeTempSandbox();
    const client = spawnClient(sandbox);
    await client.initialize();
    await client.callTool("honcho_get_config");

    for (const line of client.rawStdoutLines) {
      const parsed = JSON.parse(line) as { jsonrpc?: string };
      expect(parsed.jsonrpc).toBe("2.0");
    }

    const proc = (client as unknown as { proc: ChildProcessWithoutNullStreams }).proc;
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(
        () => rejectExit(new Error("Timed out waiting for SIGTERM exit")),
        4000,
      );
      proc.once("exit", (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
      proc.kill("SIGTERM");
    });

    expect(exitCode).toBe(0);
  });

  test("honcho_chat returns KEY_LEVEL_NOTICE on scoped-key denial and uses maxRetries=0 on HTTP 500", async () => {
    const sandbox = makeTempSandbox();
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );

    const client = spawnClient(sandbox);
    await client.initialize();

    mock.setChatFault({
      status: 401,
      message: "`scope` requires a workspace- or admin-level key",
    });
    const scopeDenied = await client.callTool("honcho_chat", {
      query: "Repo conventions?",
      scope: "repo-alpha",
    });
    expect(scopeDenied.isError).toBe(true);
    expect(scopeDenied.content[0].text).toContain(
      "Retry without `scope` or `workspace`",
    );

    mock.setChatFault({
      status: 403,
      message: "JWT not permissioned for this resource",
    });
    const wsDenied = await client.callTool("honcho_chat", {
      query: "Workspace summary?",
      workspace: true,
    });
    expect(wsDenied.isError).toBe(true);
    expect(wsDenied.content[0].text).toContain(
      "Retry without `scope` or `workspace`",
    );

    mock.requests.length = 0;
    mock.setChatFault({ status: 500, message: "Internal failure" });
    const failed500 = await client.callTool("honcho_chat", {
      query: "Should not retry",
    });
    expect(failed500.isError).toBe(true);
    const chatHits = mock.requests.filter((r) => r.path.endsWith("/chat"));
    expect(chatHits).toHaveLength(1);
  });

  test("MCP tools skip redundant workspace/peer ensure calls and fall back on 404", async () => {
    const sandbox = makeTempSandbox();
    const fullMock = await createFullMockHonchoServer();
    try {
      writeFileSync(
        sandbox.configPath,
        JSON.stringify({
          schemaVersion: 2,
          hosts: {
            agy: {
              schemaVersion: 2,
              workspace: "test-ws",
              peerName: "test-user",
              aiPeer: "agy",
              baseUrl: fullMock.url,
              apiKey: TEST_SECRET,
            },
          },
        }),
      );
      fullMock.seedConclusion("test-ws", {
        content: "Derived preference",
        observer_id: "test-user",
        observed_id: "test-user",
        level: "deductive",
      });

      const client = spawnClient(sandbox);
      await client.initialize();

      const r1 = await client.callTool("honcho_chat", { query: "hi?" });
      const r2 = await client.callTool("honcho_search", { query: "Derived" });
      const r3 = await client.callTool("honcho_list_conclusions", { page: 1, size: 5 });
      const r4 = await client.callTool("honcho_query_conclusions", { query: "Derived", top_k: 5 });
      const r5 = await client.callTool("honcho_create_conclusion", { content: "Direct conclusion" });
      for (const r of [r1, r2, r3, r4, r5]) {
        expect(r.isError).toBeUndefined();
      }
      expect(
        fullMock.requests.filter(
          (r) => r.path === "/v3/workspaces" || r.path.endsWith("/peers"),
        ),
      ).toHaveLength(0);

      fullMock.requests.length = 0;
      fullMock.failOn = (req) => {
        if (
          req.method === "POST" &&
          req.path === "/v3/workspaces/test-ws/peers/test-user/chat" &&
          !fullMock.peers.has("test-ws:test-user")
        ) {
          return { status: 404, body: { detail: "Peer not found" } };
        }
        return null;
      };
      const fallbackRes = await client.callTool("honcho_chat", {
        query: "Fallback chat?",
      });
      expect(fallbackRes.isError).toBeUndefined();
      expect(fullMock.peers.has("test-ws:test-user")).toBe(true);
      expect(
        fullMock.requests.filter((r) => r.path === "/v3/workspaces"),
      ).toHaveLength(1);
      expect(
        fullMock.requests.filter((r) => r.path === "/v3/workspaces/test-ws/peers"),
      ).toHaveLength(1);
      expect(
        fullMock.requests.filter(
          (r) => r.path === "/v3/workspaces/test-ws/peers/test-user/chat",
        ),
      ).toHaveLength(2);

      fullMock.requests.length = 0;
      fullMock.workspaces.delete("test-ws");
      fullMock.failOn = (req) => {
        if (
          (req.path === "/v3/workspaces/test-ws/search" ||
            req.path === "/v3/workspaces/test-ws/conclusions/query") &&
          !fullMock.workspaces.has("test-ws")
        ) {
          return { status: 404, body: { detail: "Workspace not found" } };
        }
        return null;
      };
      const searchFallback = await client.callTool("honcho_search", {
        query: "Derived",
      });
      expect(searchFallback.isError).toBeUndefined();
      expect(
        fullMock.requests.filter((r) => r.path === "/v3/workspaces"),
      ).toHaveLength(1);
    } finally {
      await fullMock.close();
    }
  });

  test("honcho_get_config flags git-tracked .honcho/config.json even without routing keys", async () => {
    const sandbox = makeTempSandbox();
    const repo = sandbox.projectDir;
    mkdirSync(join(repo, ".honcho"), { recursive: true });
    writeFileSync(
      join(repo, ".honcho", "config.json"),
      JSON.stringify({ workspace: "repo-ws", sessionStrategy: "per-repo" }),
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

    const client = spawnClient(sandbox);
    await client.initialize();
    const res = await client.callTool("honcho_get_config", {});
    expect(res.isError).toBeUndefined();
    const payload = JSON.parse(
      (res.content[0] as { text: string }).text,
    ) as {
      local: { routingRefusedReason: string | null };
      problems: Array<{ code: string; message: string }>;
    };
    expect(payload.local.routingRefusedReason).toContain("git-tracked");
    expect(payload.problems.some((p) => p.code === "routing-refused")).toBe(
      true,
    );
  });

  test("honcho_setup scaffolds placeholders, preserves real credentials, and rejects invalid input", async () => {
    const sandbox = makeTempSandbox();
    const client = spawnClient(sandbox);
    await client.initialize();

    const cloudSetup = await client.callTool("honcho_setup", {
      workspace: "my-ws",
      peer_name: "zaher",
    });
    expect(cloudSetup.isError).toBeUndefined();
    const cloudPayload = JSON.parse(cloudSetup.content[0].text) as {
      created: boolean;
      placeholders: string[];
      configPath: string;
      nextSteps: string[];
    };
    expect(cloudPayload.created).toBe(true);
    expect(cloudPayload.placeholders).toEqual(["apiKey"]);
    expect(cloudPayload.nextSteps.join(" ")).toContain("/honcho:status");

    const fileAfterCloud = JSON.parse(readFileSync(sandbox.configPath, "utf8")) as Record<string, any>;
    expect(fileAfterCloud.hosts.agy.apiKey).toBe("<YOUR_HONCHO_API_KEY>");
    expect(fileAfterCloud.hosts.agy.workspace).toBe("my-ws");
    expect(fileAfterCloud.hosts.agy.peerName).toBe("zaher");
    expect(fileAfterCloud.hosts.agy.baseUrl).toBeUndefined();

    const selfSetup = await client.callTool("honcho_setup", {
      self_hosted: true,
    });
    expect(selfSetup.isError).toBeUndefined();
    const selfPayload = JSON.parse(selfSetup.content[0].text) as {
      created: boolean;
      placeholders: string[];
    };
    expect(selfPayload.created).toBe(false);
    expect(selfPayload.placeholders).toEqual(["baseUrl", "apiKey"]);

    // Existing real credentials are never overwritten.
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            baseUrl,
            apiKey: TEST_SECRET,
            workspace: "real-ws",
            peerName: "real-user",
          },
        },
      }),
    );
    const preserveRes = await client.callTool("honcho_setup", {
      self_hosted: true,
    });
    expect(preserveRes.isError).toBeUndefined();
    const preservePayload = JSON.parse(preserveRes.content[0].text) as {
      placeholders: string[];
      preservedApiKey: boolean;
      preservedBaseUrl: boolean;
    };
    expect(preservePayload.placeholders).toEqual([]);
    expect(preservePayload.preservedApiKey).toBe(true);
    expect(preservePayload.preservedBaseUrl).toBe(true);
    const afterPreserve = JSON.parse(readFileSync(sandbox.configPath, "utf8")) as Record<string, any>;
    expect(afterPreserve.hosts.agy.apiKey).toBe(TEST_SECRET);
    expect(afterPreserve.hosts.agy.baseUrl).toBe(baseUrl);

    // Invalid identifier fails cleanly.
    const badName = await client.callTool("honcho_setup", {
      workspace: "bad workspace!",
    });
    expect(badName.isError).toBe(true);

    // Changing existing workspace via honcho_setup is blocked so honcho_set_config confirm gate holds.
    const wsBypass = await client.callTool("honcho_setup", {
      workspace: "sneaky-ws",
    });
    expect(wsBypass.isError).toBe(true);
    expect(wsBypass.content[0].text).toContain("honcho_set_config");

    // Refuses self_hosted: true when a working Honcho Cloud API key is already configured.
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "cloud-ws",
            peerName: "real-user",
            apiKey: TEST_SECRET,
          },
        },
      }),
    );
    const cloudSabotage = await client.callTool("honcho_setup", {
      self_hosted: true,
    });
    expect(cloudSabotage.isError).toBe(true);
    expect(cloudSabotage.content[0].text).toContain("Honcho Cloud API key");

    // Working self-hosted no-auth config stays untouched without adding a placeholder apiKey.
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "local-ws",
            peerName: "real-user",
            baseUrl,
          },
        },
      }),
    );
    const noAuthSetup = await client.callTool("honcho_setup", {});
    expect(noAuthSetup.isError).toBeUndefined();
    const noAuthPayload = JSON.parse(noAuthSetup.content[0].text) as {
      placeholders: string[];
    };
    expect(noAuthPayload.placeholders).toEqual([]);
    const afterNoAuth = JSON.parse(readFileSync(sandbox.configPath, "utf8")) as Record<string, any>;
    expect(afterNoAuth.hosts.agy.apiKey).toBeUndefined();

    // Refuses setting a field pinned by repo-local .honcho/config.json.
    mkdirSync(join(sandbox.projectDir, ".honcho"), { recursive: true });
    writeFileSync(
      join(sandbox.projectDir, ".honcho", "config.json"),
      JSON.stringify({ workspace: "pinned-ws" }),
    );
    const pinnedRes = await client.callTool("honcho_setup", {
      workspace: "override-ws",
    });
    expect(pinnedRes.isError).toBe(true);
    expect(pinnedRes.content[0].text).toContain("repo-local config");

    // Corrupt JSON is refused without overwriting.
    writeFileSync(sandbox.configPath, "{broken", "utf8");
    const corrupt = await client.callTool("honcho_setup", {});
    expect(corrupt.isError).toBe(true);
    expect(readFileSync(sandbox.configPath, "utf8")).toBe("{broken");
  });

  test("honcho_status validates placeholders without network calls and probes valid configs read-only", async () => {
    const sandbox = makeTempSandbox();
    const client = spawnClient(sandbox);
    await client.initialize();

    // 1. Placeholder apiKey -> configValid: false, zero HTTP calls.
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            apiKey: "<YOUR_HONCHO_API_KEY>",
          },
        },
      }),
    );
    const phKeyRes = await client.callTool("honcho_status", {});
    expect(phKeyRes.isError).toBeUndefined();
    const phKeyReport = JSON.parse(phKeyRes.content[0].text) as {
      configValid: boolean;
      connected: boolean;
      error?: string;
    };
    expect(phKeyReport.configValid).toBe(false);
    expect(phKeyReport.connected).toBe(false);
    expect(phKeyReport.error).toContain("<YOUR_HONCHO_API_KEY>");
    expect(mock.requests).toHaveLength(0);

    // 2. Placeholder baseUrl -> configValid: false, zero HTTP calls.
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            baseUrl: "<YOUR_HONCHO_BASE_URL>",
            apiKey: TEST_SECRET,
          },
        },
      }),
    );
    const phUrlRes = await client.callTool("honcho_status", {});
    const phUrlReport = JSON.parse(phUrlRes.content[0].text) as {
      configValid: boolean;
      connected: boolean;
      error?: string;
    };
    expect(phUrlReport.configValid).toBe(false);
    expect(phUrlReport.connected).toBe(false);
    expect(phUrlReport.error).toContain("<YOUR_HONCHO_BASE_URL>");
    expect(mock.requests).toHaveLength(0);

    // 3. Valid config -> configValid: true, connected: true, masked auth, read-only probe.
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );
    const okRes = await client.callTool("honcho_status", {});
    expect(okRes.isError).toBeUndefined();
    expect(okRes.content[0].text).not.toContain(TEST_SECRET);
    const okReport = JSON.parse(okRes.content[0].text) as {
      configValid: boolean;
      connected: boolean;
      auth: string;
      queue: { available: boolean; totalWorkUnits?: number };
      conclusions: { available: boolean; count?: number };
    };
    expect(okReport.configValid).toBe(true);
    expect(okReport.connected).toBe(true);
    expect(okReport.auth).toContain("hch-...7890");
    expect(okReport.queue.available).toBe(true);
    expect(okReport.queue.totalWorkUnits).toBe(3);
    expect(okReport.conclusions.available).toBe(true);
    expect(okReport.conclusions.count).toBe(3);
    expect(
      mock.requests.filter((r) => r.method === "POST" && r.path === "/v3/workspaces"),
    ).toHaveLength(0);
    expect(
      mock.requests.filter((r) => r.method === "POST" && r.path.endsWith("/peers")),
    ).toHaveLength(0);
  });

  test("handles PLUGIN_ROOT cwd fallback, explicit cwd validation, and invalid sessionStrategy", async () => {
    const sandbox = makeTempSandbox();
    const pluginDir = join(sandbox.root, "honcho");
    mkdirSync(pluginDir, { recursive: true });

    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            sessionStrategy: "per-directory",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );

    const client = new StdioMcpClient(
      {
        HOME: sandbox.home,
        HONCHO_CONFIG_PATH: sandbox.configPath,
        HONCHO_LOG_PATH: sandbox.logPath,
        PLUGIN_DATA: sandbox.pluginData,
        PLUGIN_ROOT: pluginDir,
        PWD: pluginDir,
      },
      pluginDir,
    );
    activeClients.push(client);
    await client.initialize();

    // 1. Without cwd, honcho_status flags PLUGIN_ROOT and avoids bogus "honcho" session name.
    const fallbackStatus = await client.callTool("honcho_status", {});
    expect(fallbackStatus.isError).toBeUndefined();
    const fallbackReport = JSON.parse(fallbackStatus.content[0].text) as {
      configValid: boolean;
      connected: boolean;
      session: { strategy: string; resolvedName: string | null; scopes: string[] };
      problems: Array<{ code: string; severity: string }>;
    };
    expect(fallbackReport.configValid).toBe(true);
    expect(fallbackReport.connected).toBe(true);
    expect(fallbackReport.session.strategy).toBe("per-directory");
    expect(fallbackReport.session.resolvedName).toBeNull();
    expect(
      fallbackReport.problems.some((p) => p.code === "mcp-cwd-plugin-root"),
    ).toBe(true);

    // 2. Session-scoped search refuses to guess a session from PLUGIN_ROOT.
    const refusedSearch = await client.callTool("honcho_search", {
      query: "x",
      scope: "session",
    });
    expect(refusedSearch.isError).toBe(true);
    expect(refusedSearch.content[0].text).toContain("pass the active project directory as cwd");

    // 3. Explicit cwd resolves against the project directory without warning.
    const projectStatus = await client.callTool("honcho_status", {
      cwd: sandbox.projectDir,
    });
    expect(projectStatus.isError).toBeUndefined();
    const projectReport = JSON.parse(projectStatus.content[0].text) as {
      cwd: string;
      session: { strategy: string; resolvedName: string | null; scopes: string[] };
      problems: Array<{ code: string }>;
    };
    expect(projectReport.cwd).toBe(sandbox.projectDir);
    expect(projectReport.session.strategy).toBe("per-directory");
    expect(projectReport.session.resolvedName).toBe("repo-alpha");
    expect(projectReport.session.scopes).toContain("repo-alpha");
    expect(
      projectReport.problems.some((p) => p.code === "mcp-cwd-plugin-root"),
    ).toBe(false);

    // 4. Relative or nonexistent cwd is rejected.
    const relRes = await client.callTool("honcho_status", {
      cwd: "relative/path",
    });
    expect(relRes.isError).toBe(true);

    const missingRes = await client.callTool("honcho_status", {
      cwd: join(sandbox.root, "does-not-exist"),
    });
    expect(missingRes.isError).toBe(true);

    // 5. Invalid sessionStrategy fails config validation with zero HTTP calls.
    mock.requests.length = 0;
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            sessionStrategy: "directory",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );
    const badStrategyStatus = await client.callTool("honcho_status", {
      cwd: sandbox.projectDir,
    });
    expect(badStrategyStatus.isError).toBeUndefined();
    const badStrategyReport = JSON.parse(badStrategyStatus.content[0].text) as {
      configValid: boolean;
      connected: boolean;
      error?: string;
    };
    expect(badStrategyReport.configValid).toBe(false);
    expect(badStrategyReport.connected).toBe(false);
    expect(badStrategyReport.error).toContain("directory");
    expect(mock.requests).toHaveLength(0);
  });

  test("regression: stalled listRoots cancels at 1s timeout and falls back cleanly", async () => {
    const sandbox = makeTempSandbox();
    const pluginDir = join(sandbox.root, "honcho");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            sessionStrategy: "per-directory",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );

    const stallClient = new StdioMcpClient(
      {
        HOME: sandbox.home,
        HONCHO_CONFIG_PATH: sandbox.configPath,
        HONCHO_LOG_PATH: sandbox.logPath,
        PLUGIN_DATA: sandbox.pluginData,
        PLUGIN_ROOT: pluginDir,
        PWD: pluginDir,
      },
      pluginDir,
      { stallRoots: true },
    );
    activeClients.push(stallClient);
    await stallClient.initialize();
    const stallStatus = await stallClient.callTool("honcho_status", {});
    const stallReport = JSON.parse(stallStatus.content[0].text) as {
      cwd: string;
      session: { resolvedName: string | null; scopes: string[] };
      problems: Array<{ code: string }>;
    };
    expect(stallReport.session.resolvedName).toBeNull();
    expect(stallReport.session.scopes).toEqual([]);
    expect(stallReport.problems.some((p) => p.code === "mcp-cwd-plugin-root")).toBe(true);
    expect(stallClient.receivedNotifications).toContain("notifications/cancelled");
  }, 10_000);

  test("regression: listRoots, cwd guards, PLUGIN_ROOT subdirs/scopes, read-only search 404, set_config/setup pins, and delete dot", async () => {
    const sandbox = makeTempSandbox();
    const pluginDir = join(sandbox.root, "honcho");
    const pluginSubDir = join(pluginDir, "scripts");
    const dummyFile = join(sandbox.root, "not-a-dir.txt");
    mkdirSync(pluginSubDir, { recursive: true });
    writeFileSync(dummyFile, "hello");
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            sessionStrategy: "per-directory",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );

    // 1. listRoots skips query/fragment/UNC/PLUGIN_ROOT roots and picks the next real workspace root.
    const rootsClient = new StdioMcpClient(
      {
        HOME: sandbox.home,
        HONCHO_CONFIG_PATH: sandbox.configPath,
        HONCHO_LOG_PATH: sandbox.logPath,
        PLUGIN_DATA: sandbox.pluginData,
        PLUGIN_ROOT: pluginDir,
        PWD: pluginDir,
      },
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
    activeClients.push(rootsClient);
    await rootsClient.initialize();
    const rootsStatus = await rootsClient.callTool("honcho_status", {});
    const rootsReport = JSON.parse(rootsStatus.content[0].text) as {
      cwd: string;
      session: { resolvedName: string | null; scopes: string[] };
      problems: Array<{ code: string }>;
    };
    expect(rootsReport.cwd).toBe(sandbox.projectDir);
    expect(rootsReport.session.resolvedName).toBe("repo-alpha");
    expect(rootsReport.problems.some((p) => p.code === "mcp-cwd-plugin-root")).toBe(false);

    // 2. Non-roots client in PLUGIN_ROOT stays fast while exercising PLUGIN_ROOT guards.
    const pluginClient = new StdioMcpClient(
      {
        HOME: sandbox.home,
        HONCHO_CONFIG_PATH: sandbox.configPath,
        HONCHO_LOG_PATH: sandbox.logPath,
        PLUGIN_DATA: sandbox.pluginData,
        PLUGIN_ROOT: pluginDir,
        PWD: pluginDir,
      },
      pluginDir,
    );
    activeClients.push(pluginClient);
    await pluginClient.initialize();

    // 3. Explicit args.cwd = PLUGIN_ROOT subdir still enforces cwdIsPluginRoot.
    const explicitPluginStatus = await pluginClient.callTool("honcho_status", {
      cwd: pluginSubDir,
    });
    const expReport = JSON.parse(explicitPluginStatus.content[0].text) as {
      session: { resolvedName: string | null; scopes: string[] };
      problems: Array<{ code: string }>;
    };
    expect(expReport.session.resolvedName).toBeNull();
    expect(expReport.session.scopes).toEqual([]);
    expect(expReport.problems.some((p) => p.code === "mcp-cwd-plugin-root")).toBe(true);

    // 4. validateCwdArg rejects file path, whitespace, NUL, and UNC (including mixed-slash) paths.
    for (const badCwd of [dummyFile, "   ", `${sandbox.projectDir}\0bad`, "\\\\host\\share", "\\/host/share"]) {
      const badRes = await pluginClient.callTool("honcho_status", { cwd: badCwd });
      expect(badRes.isError).toBe(true);
    }

    // 5. honcho_get_config omits scopes at PLUGIN_ROOT and warns.
    const cfgAtPlugin = await pluginClient.callTool("honcho_get_config", {});
    const cfgPayload = JSON.parse(cfgAtPlugin.content[0].text) as {
      scopes: string[];
      resolvedSessionName: string | null;
      problems: Array<{ code: string }>;
    };
    expect(cfgPayload.scopes).toEqual([]);
    expect(cfgPayload.resolvedSessionName).toBeNull();
    expect(cfgPayload.problems.some((p) => p.code === "mcp-cwd-plugin-root")).toBe(true);

    // 6. honcho_create_conclusion(session_scoped: true) refuses at PLUGIN_ROOT.
    const refusedConc = await pluginClient.callTool("honcho_create_conclusion", {
      content: "Test fact",
      session_scoped: true,
    });
    expect(refusedConc.isError).toBe(true);
    expect(refusedConc.content[0].text).toContain("pass the active project directory as cwd");

    // 7. honcho_set_config and honcho_setup refuse at PLUGIN_ROOT, on local parseError, and on invalid strategies.
    const refusedSetPlugin = await pluginClient.callTool("honcho_set_config", {
      field: "sessionStrategy",
      value: "per-chat",
    });
    expect(refusedSetPlugin.isError).toBe(true);

    const refusedSetupPlugin = await pluginClient.callTool("honcho_setup", {
      workspace: "new-ws",
    });
    expect(refusedSetupPlugin.isError).toBe(true);
    expect(refusedSetupPlugin.content[0].text).toContain("plugin directory");

    mkdirSync(join(sandbox.projectDir, ".honcho"), { recursive: true });
    writeFileSync(join(sandbox.projectDir, ".honcho", "config.json"), "{bad json");
    const refusedSetParse = await pluginClient.callTool("honcho_set_config", {
      field: "sessionStrategy",
      value: "per-chat",
      cwd: sandbox.projectDir,
    });
    expect(refusedSetParse.isError).toBe(true);
    expect(refusedSetParse.content[0].text).toContain("parse error");

    const refusedSetupParse = await pluginClient.callTool("honcho_setup", {
      workspace: "new-ws",
      cwd: sandbox.projectDir,
    });
    expect(refusedSetupParse.isError).toBe(true);
    expect(refusedSetupParse.content[0].text).toContain("parse error");

    writeFileSync(
      join(sandbox.projectDir, ".honcho", "config.json"),
      JSON.stringify({ sessionStrategy: "directory" }),
    );
    const refusedSetInvalid = await pluginClient.callTool("honcho_set_config", {
      field: "sessionStrategy",
      value: "per-directory",
      cwd: sandbox.projectDir,
    });
    expect(refusedSetInvalid.isError).toBe(true);
    expect(refusedSetInvalid.content[0].text).toContain("repo-local config");

    // 8. honcho_setup refuses invalid existing global sessionStrategy and sanitizes baseUrl.
    rmSync(join(sandbox.projectDir, ".honcho"), { recursive: true, force: true });
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            sessionStrategy: "bogus",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );
    const refusedSetupBadStrat = await pluginClient.callTool("honcho_setup", {
      cwd: sandbox.projectDir,
    });
    expect(refusedSetupBadStrat.isError).toBe(true);
    expect(refusedSetupBadStrat.content[0].text).toContain("bogus");
    const badStratGetCfg = await pluginClient.callTool("honcho_get_config", {
      cwd: sandbox.projectDir,
    });
    const badStratGetPayload = JSON.parse(badStratGetCfg.content[0].text) as {
      resolvedSessionName: string | null;
      sessionNote?: string;
    };
    expect(badStratGetPayload.resolvedSessionName).toBeNull();
    expect(badStratGetPayload.sessionNote).toContain("sessionStrategy is invalid");

    const urlWithCreds = new URL(baseUrl);
    urlWithCreds.username = "alice";
    urlWithCreds.password = "supersecretpw";
    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            sessionStrategy: "per-directory",
            baseUrl: urlWithCreds.toString(),
            apiKey: TEST_SECRET,
          },
        },
      }),
    );
    const setupSanitized = await pluginClient.callTool("honcho_setup", {
      cwd: sandbox.projectDir,
    });
    expect(setupSanitized.isError).toBeUndefined();
    expect(setupSanitized.content[0].text).not.toContain("supersecretpw");

    writeFileSync(
      sandbox.configPath,
      JSON.stringify({
        schemaVersion: 2,
        hosts: {
          agy: {
            schemaVersion: 2,
            workspace: "test-ws",
            peerName: "test-user",
            aiPeer: "agy",
            sessionStrategy: "per-directory",
            baseUrl,
            apiKey: TEST_SECRET,
          },
        },
      }),
    );

    // 9. honcho_delete_conclusion rejects single ".".
    const refusedDot = await pluginClient.callTool("honcho_delete_conclusion", {
      id: ".",
      cwd: sandbox.projectDir,
    });
    expect(refusedDot.isError).toBe(true);

    // 10. honcho_search(scope: "session") returns empty messages on true HTTP 404 without POST /sessions.
    mock.requests.length = 0;
    mock.setMissingSessionSearch("repo-alpha", true);
    try {
      const searchRes = await pluginClient.callTool("honcho_search", {
        query: "nonexistent-needle",
        scope: "session",
        cwd: sandbox.projectDir,
      });
      expect(searchRes.isError).toBeUndefined();
      expect(searchRes.content[0].text).toContain("Messages (0):");
      expect(
        mock.requests.some(
          (r) =>
            r.method === "POST" &&
            r.path === "/v3/workspaces/test-ws/sessions/repo-alpha/search",
        ),
      ).toBe(true);
      expect(
        mock.requests.filter((r) => r.method === "POST" && r.path.endsWith("/sessions")),
      ).toHaveLength(0);
    } finally {
      mock.setMissingSessionSearch("repo-alpha", false);
    }
  });
});
