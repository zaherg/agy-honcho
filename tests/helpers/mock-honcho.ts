import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string | string[]>;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface StoredPeer {
  id: string;
  uid: string;
  workspace_id: string;
  metadata: Record<string, unknown>;
  configuration: Record<string, unknown>;
  created_at: string;
  merged_into: null;
}

export interface StoredSession {
  id: string;
  uid: string;
  workspace_id: string;
  is_active: boolean;
  metadata: Record<string, unknown>;
  configuration: Record<string, unknown>;
  created_at: string;
  scopes: string[];
}

export interface StoredMessage {
  id: string;
  content: string;
  peer_id: string;
  session_id: string;
  workspace_id: string;
  metadata: Record<string, unknown>;
  created_at: string;
  token_count: number;
  receipt_id: string | null;
}

export interface StoredConclusion {
  id: string;
  content: string;
  observer_id: string;
  observed_id: string;
  session_id: string | null;
  level: "explicit" | "deductive" | "inductive" | "contradiction";
  source_ids: string[];
  source_message_ids: string[];
  times_derived: number;
  created_at: string;
}

export interface FaultRule {
  status: number;
  body?: unknown;
}

export interface MockHonchoOptions {
  delayMs?: number;
  failStatus?: number;
  failOn?: (
    req: RecordedRequest,
  ) => FaultRule | number | null | undefined | Promise<FaultRule | number | null | undefined>;
  defaultDialecticReply?: string;
}

export interface MockHonchoServer {
  url: string;
  port: number;
  requests: RecordedRequest[];
  workspaces: Map<string, Record<string, unknown>>;
  peers: Map<string, StoredPeer>;
  sessions: Map<string, StoredSession>;
  sessionPeers: Map<string, Record<string, Record<string, unknown>>>;
  scopes: Map<string, { id: string; metadata: Record<string, unknown>; created_at: string }>;
  messages: StoredMessage[];
  peerCards: Map<string, string[] | null>;
  conclusions: StoredConclusion[];
  dialecticReplies: Map<string, string>;
  searchResults: StoredMessage[] | null;
  queueStatus: {
    total_work_units: number;
    completed_work_units: number;
    failed_work_units: number;
    in_progress_work_units: number;
    pending_work_units: number;
  };
  delayMs: number;
  failStatus: number | null;
  failOn: MockHonchoOptions["failOn"];
  setPeerCard(
    workspace: string,
    peerId: string,
    card: string[] | null,
    target?: string,
  ): void;
  seedConclusion(
    workspace: string,
    item: Partial<StoredConclusion> & { content: string },
  ): StoredConclusion;
  seedMessage(
    workspace: string,
    sessionId: string,
    peerId: string,
    content: string,
  ): StoredMessage;
  reset(): void;
  close(): Promise<void>;
}

function cardKey(workspace: string, peerId: string, target?: string): string {
  return target ? `${workspace}:${peerId}:${target}` : `${workspace}:${peerId}`;
}

function sessionKey(workspace: string, sessionId: string): string {
  return `${workspace}:${sessionId}`;
}

function peerKey(workspace: string, peerId: string): string {
  return `${workspace}:${peerId}`;
}

function scopeKey(workspace: string, scopeId: string): string {
  return `${workspace}:${scopeId}`;
}

function parseQuery(searchParams: URLSearchParams): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const key of searchParams.keys()) {
    const all = searchParams.getAll(key);
    out[key] = all.length > 1 ? all : (all[0] ?? "");
  }
  return out;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function matchesFilter(
  item: Record<string, unknown>,
  filters?: Record<string, unknown>,
): boolean {
  if (!filters) return true;
  for (const [key, rule] of Object.entries(filters)) {
    const val = item[key];
    if (rule !== null && typeof rule === "object" && !Array.isArray(rule)) {
      const ruleObj = rule as Record<string, unknown>;
      if ("eq" in ruleObj && val !== ruleObj.eq) return false;
      if ("in" in ruleObj && Array.isArray(ruleObj.in) && !ruleObj.in.includes(val)) {
        return false;
      }
      if (
        "contains" in ruleObj &&
        (!Array.isArray(val) || !val.includes(ruleObj.contains))
      ) {
        return false;
      }
    } else if (Array.isArray(rule)) {
      if (!rule.includes(val)) return false;
    } else if (val !== rule) {
      return false;
    }
  }
  return true;
}

function paginate<T>(items: T[], page = 1, size = 50) {
  const safePage = Math.max(1, page);
  const safeSize = Math.max(1, size);
  const start = (safePage - 1) * safeSize;
  const sliced = items.slice(start, start + safeSize);
  const pages = Math.max(1, Math.ceil(items.length / safeSize));
  return {
    items: sliced,
    page: safePage,
    size: safeSize,
    total: items.length,
    pages,
    total_kind: "exact",
    next_cursor: null,
  };
}

/**
 * Start a local Honcho v3 HTTP mock server on `127.0.0.1` with configurable
 * latency, failure injection, and inspectable state.
 */
export async function createMockHonchoServer(
  options: MockHonchoOptions = {},
): Promise<MockHonchoServer> {
  const requests: RecordedRequest[] = [];
  const workspaces = new Map<string, Record<string, unknown>>();
  const peers = new Map<string, StoredPeer>();
  const sessions = new Map<string, StoredSession>();
  const sessionPeers = new Map<string, Record<string, Record<string, unknown>>>();
  const scopes = new Map<
    string,
    { id: string; metadata: Record<string, unknown>; created_at: string }
  >();
  const messages: StoredMessage[] = [];
  const peerCards = new Map<string, string[] | null>();
  const conclusions: StoredConclusion[] = [];
  const dialecticReplies = new Map<string, string>();
  let idSeq = 1;

  const state: MockHonchoServer = {
    url: "",
    port: 0,
    requests,
    workspaces,
    peers,
    sessions,
    sessionPeers,
    scopes,
    messages,
    peerCards,
    conclusions,
    dialecticReplies,
    searchResults: null,
    queueStatus: {
      total_work_units: 0,
      completed_work_units: 0,
      failed_work_units: 0,
      in_progress_work_units: 0,
      pending_work_units: 0,
    },
    delayMs: options.delayMs ?? 0,
    failStatus: options.failStatus ?? null,
    failOn: options.failOn,
    setPeerCard(workspace, peerId, card, target) {
      peerCards.set(cardKey(workspace, peerId, target), card);
    },
    seedConclusion(workspace, item) {
      const record: StoredConclusion = {
        id: item.id ?? `conc-${idSeq++}`,
        content: item.content,
        observer_id: item.observer_id ?? "user",
        observed_id: item.observed_id ?? "user",
        session_id: item.session_id ?? null,
        level: item.level ?? "deductive",
        source_ids: item.source_ids ?? [],
        source_message_ids: item.source_message_ids ?? [],
        times_derived: item.times_derived ?? 1,
        created_at: item.created_at ?? new Date().toISOString(),
      };
      conclusions.push(record);
      void workspace;
      return record;
    },
    seedMessage(workspace, sessionId, peerId, content) {
      const record: StoredMessage = {
        id: `msg-${idSeq++}`,
        content,
        peer_id: peerId,
        session_id: sessionId,
        workspace_id: workspace,
        metadata: {},
        created_at: new Date().toISOString(),
        token_count: Math.ceil(content.length / 4),
        receipt_id: `rcpt-${idSeq}`,
      };
      messages.push(record);
      return record;
    },
    reset() {
      requests.length = 0;
      workspaces.clear();
      peers.clear();
      sessions.clear();
      sessionPeers.clear();
      scopes.clear();
      messages.length = 0;
      peerCards.clear();
      conclusions.length = 0;
      dialecticReplies.clear();
      state.searchResults = null;
      state.delayMs = options.delayMs ?? 0;
      state.failStatus = options.failStatus ?? null;
      state.failOn = options.failOn;
    },
    close: async () => undefined,
  };

  let closed = false;
  const sockets = new Set<Socket>();

  const server: Server = createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const v3Idx = parsedUrl.pathname.indexOf("/v3/");
    const path = v3Idx >= 0 ? parsedUrl.pathname.slice(v3Idx) : parsedUrl.pathname;
    const method = (req.method ?? "GET").toUpperCase();
    const query = parseQuery(parsedUrl.searchParams);
    const body = await readBody(req);
    const recorded: RecordedRequest = {
      method,
      path,
      query,
      headers: { ...req.headers },
      body,
    };
    requests.push(recorded);

    if (state.delayMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, state.delayMs);
        if (typeof timer.unref === "function") timer.unref();
        req.on("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    if (closed || res.destroyed || res.writableEnded) {
      return;
    }

    const sendJson = (status: number, payload: unknown) => {
      if (closed || res.destroyed || res.writableEnded) return;
      if (status === 204) {
        res.writeHead(204);
        res.end();
        return;
      }
      const data = JSON.stringify(payload);
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(data),
      });
      res.end(data);
    };

    const customFault = state.failOn ? await state.failOn(recorded) : null;
    if (customFault !== null && customFault !== undefined) {
      const rule: FaultRule =
        typeof customFault === "number" ? { status: customFault } : customFault;
      sendJson(rule.status, rule.body ?? { detail: `Injected HTTP ${rule.status}` });
      return;
    }
    if (state.failStatus !== null) {
      sendJson(state.failStatus, { detail: `Injected HTTP ${state.failStatus}` });
      return;
    }

    const now = new Date().toISOString();
    const bodyObj =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};

    // Workspaces
    if (method === "POST" && path === "/v3/workspaces") {
      const id = String(bodyObj.id ?? "default");
      const ws = {
        id,
        uid: `ws-uid-${id}`,
        metadata: (bodyObj.metadata as Record<string, unknown>) ?? {},
        configuration: (bodyObj.configuration as Record<string, unknown>) ?? {},
        created_at: now,
      };
      workspaces.set(id, ws);
      sendJson(200, ws);
      return;
    }
    if (method === "POST" && path === "/v3/workspaces/list") {
      sendJson(200, paginate([...workspaces.values()]));
      return;
    }

    const wsMatch = path.match(/^\/v3\/workspaces\/([^/]+)(\/.*)?$/);
    if (!wsMatch) {
      sendJson(404, { detail: `Unhandled path: ${method} ${path}` });
      return;
    }

    const wsId = decodeURIComponent(wsMatch[1]!);
    const sub = wsMatch[2] ?? "";

    if (method === "PUT" && sub === "") {
      const existing = workspaces.get(wsId) ?? { id: wsId, created_at: now };
      const updated = {
        ...existing,
        metadata: bodyObj.metadata ?? existing.metadata ?? {},
        configuration: bodyObj.configuration ?? existing.configuration ?? {},
      };
      workspaces.set(wsId, updated);
      sendJson(200, updated);
      return;
    }
    if (method === "DELETE" && sub === "") {
      workspaces.delete(wsId);
      sendJson(204, null);
      return;
    }

    // Queue status
    if (method === "GET" && sub === "/queue/status") {
      sendJson(200, state.queueStatus);
      return;
    }

    // Workspace search / chat
    if (method === "POST" && sub === "/search") {
      const q = String(bodyObj.query ?? "").toLowerCase();
      const limit = Number(bodyObj.limit ?? 10);
      const source = state.searchResults ?? messages.filter((m) => m.workspace_id === wsId);
      const hits = source
        .filter((m) => !q || m.content.toLowerCase().includes(q))
        .slice(0, limit);
      sendJson(200, hits);
      return;
    }
    if (method === "POST" && sub === "/chat") {
      const q = String(bodyObj.query ?? "");
      const content =
        dialecticReplies.get(q) ??
        options.defaultDialecticReply ??
        `Mock workspace reply for: ${q}`;
      sendJson(200, { content, evidence: null });
      return;
    }

    // Peers
    if (method === "POST" && sub === "/peers") {
      const id = String(bodyObj.id ?? "user");
      const key = peerKey(wsId, id);
      const existing = peers.get(key);
      const peer: StoredPeer = {
        id,
        uid: existing?.uid ?? `peer-uid-${id}`,
        workspace_id: wsId,
        metadata:
          (bodyObj.metadata as Record<string, unknown>) ?? existing?.metadata ?? {},
        configuration:
          (bodyObj.configuration as Record<string, unknown>) ??
          existing?.configuration ??
          {},
        created_at: existing?.created_at ?? now,
        merged_into: null,
      };
      peers.set(key, peer);
      sendJson(200, peer);
      return;
    }
    if (method === "POST" && sub === "/peers/list") {
      const items = [...peers.values()].filter((p) => p.workspace_id === wsId);
      sendJson(200, paginate(items));
      return;
    }

    const peerMatch = sub.match(/^\/peers\/([^/]+)(\/.*)?$/);
    if (peerMatch) {
      const peerId = decodeURIComponent(peerMatch[1]!);
      const peerSub = peerMatch[2] ?? "";
      const key = peerKey(wsId, peerId);

      if (method === "PUT" && peerSub === "") {
        const existing = peers.get(key);
        const updated: StoredPeer = {
          id: peerId,
          uid: existing?.uid ?? `peer-uid-${peerId}`,
          workspace_id: wsId,
          metadata:
            (bodyObj.metadata as Record<string, unknown>) ?? existing?.metadata ?? {},
          configuration:
            (bodyObj.configuration as Record<string, unknown>) ??
            existing?.configuration ??
            {},
          created_at: existing?.created_at ?? now,
          merged_into: null,
        };
        peers.set(key, updated);
        sendJson(200, updated);
        return;
      }

      if (method === "GET" && peerSub === "/card") {
        const target = typeof query.target === "string" ? query.target : undefined;
        const card = peerCards.get(cardKey(wsId, peerId, target)) ?? null;
        sendJson(200, { peer_card: card });
        return;
      }

      if (method === "PUT" && peerSub === "/card") {
        const target = typeof query.target === "string" ? query.target : undefined;
        const card = Array.isArray(bodyObj.peer_card)
          ? (bodyObj.peer_card as string[])
          : null;
        peerCards.set(cardKey(wsId, peerId, target), card);
        sendJson(200, { peer_card: card });
        return;
      }

      if (method === "POST" && peerSub === "/chat") {
        const q = String(bodyObj.query ?? "");
        const content =
          dialecticReplies.get(q) ??
          options.defaultDialecticReply ??
          `Mock peer reply for ${peerId}: ${q}`;
        sendJson(200, { content, evidence: null });
        return;
      }

      if (method === "POST" && peerSub === "/representation") {
        sendJson(200, { representation: "" });
        return;
      }

      if (method === "GET" && peerSub === "/context") {
        const target = typeof query.target === "string" ? query.target : peerId;
        sendJson(200, {
          peer_id: peerId,
          target_id: target,
          representation: null,
          peer_card: peerCards.get(cardKey(wsId, peerId)) ?? null,
        });
        return;
      }

      if (method === "POST" && peerSub === "/search") {
        const q = String(bodyObj.query ?? "").toLowerCase();
        const limit = Number(bodyObj.limit ?? 10);
        const hits = messages
          .filter(
            (m) =>
              m.workspace_id === wsId &&
              m.peer_id === peerId &&
              (!q || m.content.toLowerCase().includes(q)),
          )
          .slice(0, limit);
        sendJson(200, hits);
        return;
      }

      if (method === "POST" && peerSub === "/sessions") {
        const items = [...sessions.values()].filter((s) => s.workspace_id === wsId);
        sendJson(200, paginate(items));
        return;
      }
    }

    // Scopes
    if (method === "POST" && sub === "/scopes") {
      const id = String(bodyObj.id ?? "default");
      const entry = {
        id,
        metadata: (bodyObj.metadata as Record<string, unknown>) ?? {},
        created_at: now,
      };
      scopes.set(scopeKey(wsId, id), entry);
      sendJson(200, entry);
      return;
    }
    if (method === "POST" && sub === "/scopes/list") {
      const items = [...scopes.values()];
      sendJson(200, paginate(items));
      return;
    }
    const scopeMatch = sub.match(/^\/scopes\/([^/]+)(\/.*)?$/);
    if (scopeMatch) {
      const scopeId = decodeURIComponent(scopeMatch[1]!);
      const scopeSub = scopeMatch[2] ?? "";
      const existing = scopes.get(scopeKey(wsId, scopeId));

      if (method === "GET" && scopeSub === "") {
        if (!existing) {
          sendJson(404, { detail: "Scope not found" });
          return;
        }
        sendJson(200, existing);
        return;
      }
      if (method === "POST" && scopeSub === "/sessions") {
        const ids = Array.isArray(bodyObj.session_ids)
          ? (bodyObj.session_ids as string[])
          : [];
        for (const sid of ids) {
          const s = sessions.get(sessionKey(wsId, sid));
          if (s && !s.scopes.includes(scopeId)) {
            s.scopes.push(scopeId);
          }
        }
        sendJson(200, {});
        return;
      }
      if (method === "POST" && scopeSub === "/sessions/remove") {
        const ids = Array.isArray(bodyObj.session_ids)
          ? (bodyObj.session_ids as string[])
          : [];
        for (const sid of ids) {
          const s = sessions.get(sessionKey(wsId, sid));
          if (s) {
            s.scopes = s.scopes.filter((x) => x !== scopeId);
          }
        }
        sendJson(200, {});
        return;
      }
      if (method === "GET" && scopeSub === "/status") {
        sendJson(200, { backfill_status: {} });
        return;
      }
    }

    // Sessions
    if (method === "POST" && sub === "/sessions") {
      const id = String(bodyObj.id ?? "default");
      const key = sessionKey(wsId, id);
      const existing = sessions.get(key);
      const reqScopes = Array.isArray(bodyObj.scopes)
        ? (bodyObj.scopes as string[])
        : [];
      const mergedScopes = existing ? [...existing.scopes] : [];
      for (const sc of reqScopes) {
        if (!mergedScopes.includes(sc)) mergedScopes.push(sc);
        if (!scopes.has(scopeKey(wsId, sc))) {
          scopes.set(scopeKey(wsId, sc), { id: sc, metadata: {}, created_at: now });
        }
      }
      const sess: StoredSession = {
        id,
        uid: existing?.uid ?? `sess-uid-${id}`,
        workspace_id: wsId,
        is_active: true,
        metadata:
          (bodyObj.metadata as Record<string, unknown>) ?? existing?.metadata ?? {},
        configuration:
          (bodyObj.configuration as Record<string, unknown>) ??
          existing?.configuration ??
          {},
        created_at: existing?.created_at ?? now,
        scopes: mergedScopes,
      };
      sessions.set(key, sess);
      if (bodyObj.peers && typeof bodyObj.peers === "object") {
        sessionPeers.set(key, {
          ...(sessionPeers.get(key) ?? {}),
          ...(bodyObj.peers as Record<string, Record<string, unknown>>),
        });
      }
      sendJson(200, sess);
      return;
    }
    if (method === "POST" && sub === "/sessions/list") {
      const filters = bodyObj.filters as Record<string, unknown> | undefined;
      const scopeFilter = typeof bodyObj.scope === "string" ? bodyObj.scope : undefined;
      let items = [...sessions.values()].filter((s) => s.workspace_id === wsId);
      if (scopeFilter) {
        items = items.filter((s) => s.scopes.includes(scopeFilter));
      }
      items = items.filter((s) =>
        matchesFilter(s as unknown as Record<string, unknown>, filters),
      );
      sendJson(200, paginate(items));
      return;
    }

    const sessMatch = sub.match(/^\/sessions\/([^/]+)(\/.*)?$/);
    if (sessMatch) {
      const sessId = decodeURIComponent(sessMatch[1]!);
      const sessSub = sessMatch[2] ?? "";
      const key = sessionKey(wsId, sessId);

      if (method === "PUT" && sessSub === "") {
        const existing = sessions.get(key);
        const sess: StoredSession = {
          id: sessId,
          uid: existing?.uid ?? `sess-uid-${sessId}`,
          workspace_id: wsId,
          is_active: true,
          metadata:
            (bodyObj.metadata as Record<string, unknown>) ?? existing?.metadata ?? {},
          configuration:
            (bodyObj.configuration as Record<string, unknown>) ??
            existing?.configuration ??
            {},
          created_at: existing?.created_at ?? now,
          scopes: existing?.scopes ?? [],
        };
        sessions.set(key, sess);
        sendJson(200, sess);
        return;
      }

      if (method === "DELETE" && sessSub === "") {
        sessions.delete(key);
        sessionPeers.delete(key);
        sendJson(204, null);
        return;
      }

      if (method === "POST" && sessSub === "/peers") {
        sessionPeers.set(key, {
          ...(sessionPeers.get(key) ?? {}),
          ...(bodyObj as Record<string, Record<string, unknown>>),
        });
        sendJson(200, {});
        return;
      }

      if (method === "PUT" && sessSub === "/peers") {
        sessionPeers.set(key, bodyObj as Record<string, Record<string, unknown>>);
        sendJson(200, {});
        return;
      }

      if (method === "GET" && sessSub === "/peers") {
        const peerIds = Object.keys(sessionPeers.get(key) ?? {});
        const items = peerIds
          .map((pid) => peers.get(peerKey(wsId, pid)))
          .filter((p): p is StoredPeer => Boolean(p));
        sendJson(200, paginate(items));
        return;
      }

      if (method === "POST" && sessSub === "/messages") {
        const rawList = Array.isArray(bodyObj.messages)
          ? (bodyObj.messages as Array<Record<string, unknown>>)
          : [];
        const created: StoredMessage[] = rawList.map((m) => {
          const content = String(m.content ?? "");
          const record: StoredMessage = {
            id: `msg-${idSeq++}`,
            content,
            peer_id: String(m.peer_id ?? "user"),
            session_id: sessId,
            workspace_id: wsId,
            metadata: (m.metadata as Record<string, unknown>) ?? {},
            created_at:
              typeof m.created_at === "string" ? m.created_at : now,
            token_count: Math.ceil(content.length / 4),
            receipt_id: `rcpt-${idSeq}`,
          };
          messages.push(record);
          return record;
        });
        sendJson(200, created);
        return;
      }

      if (method === "POST" && sessSub === "/messages/list") {
        const items = messages.filter(
          (m) => m.workspace_id === wsId && m.session_id === sessId,
        );
        sendJson(
          200,
          paginate(
            items,
            Number(query.page ?? 1),
            Number(query.size ?? 50),
          ),
        );
        return;
      }

      if (method === "POST" && sessSub === "/search") {
        const q = String(bodyObj.query ?? "").toLowerCase();
        const limit = Number(bodyObj.limit ?? 10);
        const hits = messages
          .filter(
            (m) =>
              m.workspace_id === wsId &&
              m.session_id === sessId &&
              (!q || m.content.toLowerCase().includes(q)),
          )
          .slice(0, limit);
        sendJson(200, hits);
        return;
      }

      if (method === "GET" && sessSub === "/context") {
        const items = messages.filter(
          (m) => m.workspace_id === wsId && m.session_id === sessId,
        );
        sendJson(200, {
          id: sessId,
          messages: items,
          summary: null,
          peer_representation: null,
          peer_card: null,
        });
        return;
      }

      if (method === "GET" && sessSub === "/summaries") {
        sendJson(200, {
          id: sessId,
          short_summary: null,
          long_summary: null,
        });
        return;
      }
    }

    // Conclusions
    if (method === "POST" && sub === "/conclusions") {
      const rawList = Array.isArray(bodyObj.conclusions)
        ? (bodyObj.conclusions as Array<Record<string, unknown>>)
        : [];
      const created: StoredConclusion[] = rawList.map((c) => {
        const item: StoredConclusion = {
          id: `conc-${idSeq++}`,
          content: String(c.content ?? ""),
          observer_id: String(c.observer_id ?? "user"),
          observed_id: String(c.observed_id ?? "user"),
          session_id: typeof c.session_id === "string" ? c.session_id : null,
          level: "explicit",
          source_ids: [],
          source_message_ids: [],
          times_derived: 1,
          created_at: now,
        };
        conclusions.push(item);
        return item;
      });
      sendJson(200, created);
      return;
    }

    if (method === "POST" && sub === "/conclusions/list") {
      const filters = bodyObj.filters as Record<string, unknown> | undefined;
      const filtered = conclusions.filter((c) =>
        matchesFilter(c as unknown as Record<string, unknown>, filters),
      );
      sendJson(
        200,
        paginate(
          filtered,
          Number(query.page ?? 1),
          Number(query.size ?? 50),
        ),
      );
      return;
    }

    if (method === "POST" && sub === "/conclusions/query") {
      const q = String(bodyObj.query ?? "").toLowerCase();
      const topK = Number(bodyObj.top_k ?? 10);
      const filters = bodyObj.filters as Record<string, unknown> | undefined;
      const hits = conclusions
        .filter((c) =>
          matchesFilter(c as unknown as Record<string, unknown>, filters),
        )
        .filter((c) => !q || c.content.toLowerCase().includes(q))
        .slice(0, topK);
      sendJson(200, hits);
      return;
    }

    const concMatch = sub.match(/^\/conclusions\/([^/]+)$/);
    if (concMatch) {
      const concId = decodeURIComponent(concMatch[1]!);
      if (method === "GET") {
        const found = conclusions.find((c) => c.id === concId);
        if (!found) {
          sendJson(404, { detail: "Conclusion not found" });
          return;
        }
        sendJson(200, found);
        return;
      }
      if (method === "DELETE") {
        const idx = conclusions.findIndex((c) => c.id === concId);
        if (idx >= 0) conclusions.splice(idx, 1);
        sendJson(204, null);
        return;
      }
    }

    sendJson(404, { detail: `Unhandled route: ${method} ${path}` });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });

  const addr = server.address() as AddressInfo;
  state.port = addr.port;
  state.url = `http://127.0.0.1:${addr.port}`;
  state.close = () =>
    new Promise<void>((resolveClose) => {
      closed = true;
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      server.close(() => resolveClose());
    });

  return state;
}
