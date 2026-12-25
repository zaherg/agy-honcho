import {
  Honcho,
  Peer,
  Session,
  type HonchoConfig,
} from "@honcho-ai/sdk";
import {
  telemetryHeaders,
  type Env,
} from "@honcho-ai/harness-plugin-core";
import type { HonchoAgyConfig, HonchoAuthInfo } from "./types.js";

export interface ClientOverrides {
  env?: Env;
  timeout?: number;
  maxRetries?: number;
  model?: string;
  pluginVersion?: string;
  hostVersion?: string;
}

interface PatchedHttpClient {
  apiKey?: string;
  buildURL: (path: string, query?: Record<string, unknown>) => string;
}

function extractBasePathPrefix(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    const trimmed = parsed.pathname.replace(/\/+$/, "");
    return trimmed === "/" ? "" : trimmed;
  } catch {
    return "";
  }
}

/**
 * Instantiate `Honcho` while preserving any pathname prefix on reverse-proxy
 * `baseURL` values (the SDK's `new URL(path, baseURL)` otherwise discards
 * base path prefixes when `path` begins with `/`).
 */
export function newHonchoClient(options: HonchoConfig): Honcho {
  const honcho = new Honcho(options);
  const prefix = extractBasePathPrefix(honcho.baseURL);

  if (prefix) {
    const http = honcho.http as unknown as PatchedHttpClient;
    const origBuildURL = http.buildURL.bind(http);
    http.buildURL = (path: string, query?: Record<string, unknown>) => {
      if (/^https?:\/\//i.test(path)) {
        return origBuildURL(path, query);
      }
      if (path.startsWith("/")) {
        const prefixed =
          path === prefix || path.startsWith(`${prefix}/`)
            ? path
            : `${prefix}${path}`;
        return origBuildURL(prefixed, query);
      }
      return origBuildURL(`${prefix}/${path}`, query);
    };
  }

  return honcho;
}

/**
 * Create a ready-to-use `Honcho` client from resolved `HonchoAgyConfig`,
 * supporting self-hosted no-auth servers without sending an `Authorization`
 * header.
 */
export async function createHonchoClient(
  config: HonchoAgyConfig,
  overrides: ClientOverrides = {},
): Promise<{ honcho: Honcho; auth: HonchoAuthInfo }> {
  const auth: HonchoAuthInfo = { ...config.auth };

  const headers = telemetryHeaders({
    host: "agy",
    hostVersion: overrides.hostVersion,
    plugin: "agy-honcho",
    pluginVersion: overrides.pluginVersion,
    model: overrides.model,
  });

  const honcho = newHonchoClient({
    workspaceId: config.workspace,
    baseURL: config.baseUrl,
    apiKey: auth.token,
    timeout: overrides.timeout,
    maxRetries: overrides.maxRetries,
    defaultHeaders: headers,
  });

  // Prevent ambient process.env.HONCHO_API_KEY from bleeding into a resolved no-auth client.
  if (auth.source === "none") {
    (honcho.http as unknown as PatchedHttpClient).apiKey = undefined;
  }

  return { honcho, auth };
}

function normalizeScopes(scopes?: string[]): string[] {
  if (!scopes || scopes.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of scopes) {
    const trimmed = s.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export const SCOPES_DENIED_NOTICE =
  "This Honcho key cannot add sessions to scopes (requires a workspace-level key); saving session without repo/host scopes.";

export interface SessionLookupResult {
  ok: boolean;
  session: Session | null;
}

export interface OpenSessionOptions {
  onScopesDenied?: (error: unknown) => void;
  peers?: Peer[];
  prefetchedLookup?: SessionLookupResult;
}

export interface QueueStatusLike {
  totalWorkUnits: number;
  completedWorkUnits: number;
  inProgressWorkUnits: number;
  pendingWorkUnits: number;
  failedWorkUnits: number;
}

export interface ProbeResult {
  honcho: Honcho;
  auth: HonchoAuthInfo;
  latencyMs: number;
  queueStatus: QueueStatusLike | null;
  scopedKey: boolean;
}

/** Extract numeric HTTP `status` from an error object, or `null` if absent. */
export function getHttpStatus(err: unknown): number | null {
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return null;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * True when Honcho refused scope membership because the key is not
 * workspace-level (401/403 matching "scope membership").
 */
export function isScopeDenied(error: unknown): boolean {
  const status = getHttpStatus(error);
  const message = getErrorMessage(error);
  return (status === 401 || status === 403) && /scope membership/i.test(message);
}

/**
 * True when Honcho has no session by this name or one with zero messages, so
 * attaching scopes does not trigger a server-side backfill. Returns `false` on
 * any lookup error to avoid queueing unwanted backfill on unknown state.
 */
export async function isNewToHoncho(
  honcho: Pick<Honcho, "sessions">,
  sessionName: string,
): Promise<boolean> {
  try {
    const page = await honcho.sessions({ filters: { id: sessionName }, size: 1 });
    const found = page.items.find((item) => item.id === sessionName) ?? page.items[0];
    if (!found) {
      return true;
    }
    const messages = await found.messages({ size: 1 });
    return messages.items.length === 0;
  } catch {
    return false;
  }
}

/**
 * Build the deduplicated peer list using Honcho's default observation behavior
 * (each peer observes itself only).
 */
export function defaultSessionPeers(userPeer: Peer, aiPeer: Peer): Peer[] {
  return aiPeer.id === userPeer.id ? [userPeer] : [userPeer, aiPeer];
}

function parseQueueStatus(raw: unknown): QueueStatusLike {
  const obj =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const num = (snake: string, camel: string) => {
    const v = obj[snake] ?? obj[camel];
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  };
  return {
    totalWorkUnits: num("total_work_units", "totalWorkUnits"),
    completedWorkUnits: num("completed_work_units", "completedWorkUnits"),
    inProgressWorkUnits: num("in_progress_work_units", "inProgressWorkUnits"),
    pendingWorkUnits: num("pending_work_units", "pendingWorkUnits"),
    failedWorkUnits: num("failed_work_units", "failedWorkUnits"),
  };
}

/**
 * Read-only connectivity and auth probe that creates neither workspaces nor
 * peers. Uses `/queue/status`, falling back to `POST /v3/workspaces/list` when
 * the configured workspace has not been lazily created yet (HTTP 404), and to
 * `GET /peers/_probe/card` when a workspace-scoped key is refused access to
 * admin endpoints.
 */
export async function probeHoncho(
  config: HonchoAgyConfig,
  overrides: ClientOverrides = {},
): Promise<ProbeResult> {
  const { honcho, auth } = await createHonchoClient(config, {
    ...overrides,
    maxRetries: 0,
  });
  const ws = encodeURIComponent(config.workspace);
  const t0 = Date.now();
  const isScopedDenial = (status: number | null, msg: string): boolean =>
    (status === 401 || status === 403) &&
    /permissioned|admin|scoped/i.test(msg);

  const probeScopedPeerCard = async (): Promise<ProbeResult> => {
    try {
      await honcho.http.get(
        `/v3/workspaces/${ws}/peers/${encodeURIComponent("_probe")}/card`,
      );
    } catch (cardErr) {
      if (getHttpStatus(cardErr) !== 404) {
        throw cardErr;
      }
    }
    return {
      honcho,
      auth,
      latencyMs: Date.now() - t0,
      queueStatus: null,
      scopedKey: true,
    };
  };

  try {
    const raw = await honcho.http.get(`/v3/workspaces/${ws}/queue/status`);
    return {
      honcho,
      auth,
      latencyMs: Date.now() - t0,
      queueStatus: parseQueueStatus(raw),
      scopedKey: false,
    };
  } catch (err) {
    const status = getHttpStatus(err);
    const message = getErrorMessage(err);
    if (isScopedDenial(status, message)) {
      return await probeScopedPeerCard();
    }
    if (status === 404) {
      try {
        await honcho.http.post("/v3/workspaces/list", {
          body: { filters: { id: config.workspace } },
          query: { page: 1, size: 1 },
        });
        return {
          honcho,
          auth,
          latencyMs: Date.now() - t0,
          queueStatus: null,
          scopedKey: false,
        };
      } catch (listErr) {
        if (
          isScopedDenial(getHttpStatus(listErr), getErrorMessage(listErr))
        ) {
          return await probeScopedPeerCard();
        }
        throw listErr;
      }
    }
    throw err;
  }
}

/**
 * Ensure the workspace and both user/AI peers exist in parallel (relying on
 * the SDK's memoized `_workspaceReady` check so `POST /workspaces` runs once).
 */
export async function ensureWorkspaceAndPeers(
  honcho: Honcho,
  peerName: string,
  aiPeerName: string,
): Promise<{ userPeer: Peer; aiPeer: Peer }> {
  if (peerName === aiPeerName) {
    const userPeer = await honcho.peer(peerName);
    return { userPeer, aiPeer: userPeer };
  }
  const [userPeer, aiPeer] = await Promise.all([
    honcho.peer(peerName),
    honcho.peer(aiPeerName),
  ]);
  return { userPeer, aiPeer };
}

/**
 * Look up an existing session for scope-attachment checks without throwing on
 * lookup errors, enabling concurrent execution alongside peer setup.
 */
export async function prefetchSessionForScopes(
  honcho: Pick<Honcho, "sessions">,
  sessionName: string,
  shared: boolean,
): Promise<SessionLookupResult> {
  try {
    const page = await honcho.sessions({
      filters: { id: sessionName },
      includeScopes: shared,
      size: 1,
    });
    const exact = page.items.find((item) => item.id === sessionName);
    const found = shared ? (exact ?? null) : (exact ?? page.items[0] ?? null);
    return { ok: true, session: found };
  } catch {
    return { ok: false, session: null };
  }
}

/**
 * Open or create a Honcho session, attaching scopes cleanly. For `shared`
 * sessions (`per-repo`, `per-directory`, or repo-local `sessionName`), checks
 * existing scope membership first and attaches only missing scopes. For
 * non-shared (`per-chat`) sessions, attaches scopes only when the session is
 * new or empty (`isNewToHoncho`) to avoid server-side backfill storms.
 */
export async function openSession(
  honcho: Honcho,
  name: string,
  scopes?: string[],
  shared = false,
  opts: OpenSessionOptions = {},
): Promise<Session> {
  const targetScopes = normalizeScopes(scopes);
  const peersOption =
    opts.peers && opts.peers.length > 0 ? { peers: opts.peers } : undefined;

  if (targetScopes.length === 0) {
    return honcho.session(name, peersOption);
  }

  if (shared) {
    const lookup =
      opts.prefetchedLookup ?? (await prefetchSessionForScopes(honcho, name, true));
    const existing = lookup.ok ? lookup.session : null;
    if (existing) {
      const current = new Set(existing.scopes ?? []);
      const missing = targetScopes.filter((s) => !current.has(s));
      let deniedNotified = false;
      const tasks: Promise<unknown>[] = missing.map(async (scopeId) => {
        try {
          const scope = await honcho.scope(scopeId);
          await scope.addSessions([existing]);
        } catch (err) {
          if (isScopeDenied(err)) {
            if (!deniedNotified) {
              deniedNotified = true;
              opts.onScopesDenied?.(err);
            }
            return;
          }
          throw err;
        }
      });
      if (peersOption) {
        tasks.push(existing.addPeers(peersOption.peers));
      }
      if (tasks.length > 0) {
        await Promise.all(tasks);
      }
      return existing;
    }
  } else {
    let attach: boolean;
    if (opts.prefetchedLookup) {
      if (!opts.prefetchedLookup.ok) {
        attach = false;
      } else if (!opts.prefetchedLookup.session) {
        attach = true;
      } else {
        try {
          const messages = await opts.prefetchedLookup.session.messages({ size: 1 });
          attach = messages.items.length === 0;
        } catch {
          attach = false;
        }
      }
    } else {
      attach = await isNewToHoncho(honcho, name);
    }
    if (!attach) {
      return honcho.session(name, peersOption);
    }
  }

  try {
    return await honcho.session(name, {
      ...(peersOption ?? {}),
      scopes: targetScopes,
    });
  } catch (err) {
    if (isScopeDenied(err)) {
      opts.onScopesDenied?.(err);
      return honcho.session(name, peersOption);
    }
    const status = getHttpStatus(err);
    if (status === 400 || status === 422) {
      return honcho.session(name, peersOption);
    }
    throw err;
  }
}

/**
 * Open or create a Honcho session and ensure `peers` are attached, passing
 * peers inline on session creation/ensure to eliminate an extra round trip.
 */
export async function openSessionWithPeers(
  honcho: Honcho,
  name: string,
  peers: Peer[],
  scopes?: string[],
  shared = false,
  opts: Omit<OpenSessionOptions, "peers"> = {},
): Promise<Session> {
  return openSession(honcho, name, scopes, shared, { ...opts, peers });
}

/**
 * Race `promise` against a millisecond deadline (used where SDK methods do not
 * expose an `AbortSignal`).
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label = "operation",
): Promise<T> {
  if (ms <= 0) return promise;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${ms}ms`));
        }, ms);
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

const NOOP_ENSURE = async (): Promise<void> => undefined;

interface WorkspaceEnsureInternal {
  _workspaceReady?: Promise<void>;
}

/**
 * Mark a `Honcho` instance as having an ensured workspace so direct RPC calls
 * skip `POST /v3/workspaces`. Callers must catch HTTP `404`, call
 * `resetWorkspaceEnsure(honcho)`, and fall back to normal ensure calls.
 */
export function skipWorkspaceEnsure(honcho: Honcho): void {
  // The Honcho SDK exposes no constructor option to defer the memoized _ensureWorkspace call.
  (honcho as unknown as WorkspaceEnsureInternal)._workspaceReady =
    Promise.resolve();
}

/** Clear any skipped or memoized workspace-ensure state before falling back to ensure calls. */
export function resetWorkspaceEnsure(honcho: Honcho): void {
  (honcho as unknown as WorkspaceEnsureInternal)._workspaceReady = undefined;
}

/**
 * Construct lightweight `Session` and `Peer` SDK handles that skip redundant
 * `POST /workspaces`, `POST /sessions`, and `POST /peers` ensure calls on
 * known-existing conversations.
 */
export function makeNoEnsureHandles(
  honcho: Honcho,
  sessionName: string,
  peerId: string,
): { session: Session; peer: Peer } {
  return {
    session: new Session(
      sessionName,
      honcho.workspaceId,
      honcho.http,
      undefined,
      undefined,
      NOOP_ENSURE,
    ),
    peer: new Peer(
      peerId,
      honcho.workspaceId,
      honcho.http,
      undefined,
      undefined,
      NOOP_ENSURE,
    ),
  };
}
