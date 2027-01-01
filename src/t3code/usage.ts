import WebSocket from "ws";
import type { HostHealth, T3UsageSource, UsageSnapshot, UsageWindow, UsageWindowKind } from "#agents";
import { clampPercent, usageWindowKind } from "#usage";
import { cancelResponseBody, readBoundedResponseBody } from "../runtime/http.js";
import {
  defaultT3ConfigPath,
  type LocalConnection,
  type LocalConnectionOptions,
  readLocalConnection,
  readPrivateConfig,
} from "./local-connection.js";
import { readSavedSshConnections, type T3SshConnection, T3CredentialRejectedError, t3SshRequest } from "./ssh.js";

const REQUEST_TIMEOUT_MS = 5_000;
const SOCKET_CLOSE_TIMEOUT_MS = 500;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const MAX_TICKET_BYTES = 16 * 1024;
const FRESH_MS = 5 * 60_000;

export type T3UsageProvider = T3UsageSource;
export type T3UsageSnapshots = Partial<Record<T3UsageProvider, UsageSnapshot>>;
export type T3UsageStale = Partial<Record<T3UsageProvider, boolean>>;
export type T3UsageReaderOptions = LocalConnectionOptions;

type CachedSource = { identity: string; snapshots: T3UsageSnapshots; readyAt: number };
type LocalPollResult =
  | { snapshots: T3UsageSnapshots; identity: string; readyAt: number }
  | { failure: FailureReason; offline: boolean; identity?: string };
type RemotePollResult = { fresh: T3UsageSnapshots[]; stale: T3UsageSnapshots[] };

type FailureReason =
  | "credential-rejected"
  | "runtime-unavailable"
  | "timeout"
  | "invalid-response"
  | "unsupported-platform";

const DRIVERS: Record<string, T3UsageProvider> = {
  codex: "t3-codex",
  claudeAgent: "t3-claude",
  opencode: "t3-opencode",
  antigravity: "t3-antigravity",
};

export class T3UsageReader {
  snapshots: T3UsageSnapshots = {};
  stale: T3UsageStale = {};
  health: HostHealth = { state: "connecting", reason: "awaiting-snapshot", changedAt: Date.now() };
  private pending?: Promise<void>;
  private abort?: AbortController;
  private generation = 0;
  private readonly reported = new Set<FailureReason>();
  private localCache?: CachedSource;
  private readonly remoteCaches = new Map<string, CachedSource>();
  private readonly remoteRejected = new Set<string>();
  private remoteFailed = false;

  constructor(
    private readonly log: (message: string) => void,
    private readonly options: T3UsageReaderOptions = {},
  ) {}

  refresh(): Promise<void> {
    if (this.pending) return this.pending;
    const generation = this.generation;
    const abort = new AbortController();
    this.abort = abort;
    const pending = Promise.race([this.poll(generation, abort.signal), this.cancelled(abort.signal)]).finally(() => {
      if (this.pending === pending) {
        this.pending = undefined;
        if (this.abort === abort) this.abort = undefined;
      }
    });
    this.pending = pending;
    return pending;
  }

  stop(): void {
    this.generation++;
    this.pending = undefined;
    const abort = this.abort;
    this.abort = undefined;
    abort?.abort();
  }

  private cancelled(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = () => {
        signal.removeEventListener("abort", done);
        resolve();
      };
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private isCurrent(generation: number, signal: AbortSignal): boolean {
    return generation === this.generation && !signal.aborted;
  }

  private async poll(generation: number, signal: AbortSignal): Promise<void> {
    if (!this.isCurrent(generation, signal)) return;
    if (process.platform === "win32") {
      this.enterOffline("unsupported-platform");
      return;
    }
    const [local, remote] = await Promise.all([
      this.pollLocal(generation, signal),
      this.pollRemote(generation, signal),
    ]);
    if (!this.isCurrent(generation, signal) || "cancelled" in local) return;
    let localFresh: T3UsageSnapshots | undefined;
    let localStale: T3UsageSnapshots | undefined;
    if ("snapshots" in local) {
      this.localCache = { identity: local.identity, snapshots: local.snapshots, readyAt: local.readyAt };
      localFresh = local.snapshots;
    } else {
      if (local.offline || (local.identity !== undefined && local.identity !== this.localCache?.identity))
        this.localCache = undefined;
      else if (this.localCache) {
        if (Date.now() - this.localCache.readyAt > FRESH_MS) this.localCache = undefined;
        else localStale = this.localCache.snapshots;
      }
    }
    const resolved = resolveUsage(
      localFresh ? [localFresh, ...remote.fresh] : remote.fresh,
      localStale ? [localStale, ...remote.stale] : remote.stale,
    );
    if (!sameSnapshots(this.snapshots, resolved.snapshots)) this.snapshots = resolved.snapshots;
    this.stale = resolved.stale;
    if ("snapshots" in local) {
      this.enterReady();
      return;
    }
    this.reportFailure(local.failure);
    if (remote.fresh.some(hasWindows)) {
      this.setHealth({ state: "ready", changedAt: Date.now() });
    } else if (local.offline) {
      if (hasWindows(this.snapshots)) this.setDegraded();
      else this.setHealth({ state: "offline", changedAt: Date.now() });
    } else this.setDegraded();
  }

  private async pollLocal(generation: number, signal: AbortSignal): Promise<LocalPollResult | { cancelled: true }> {
    const startedAt = Date.now();
    const remaining = () => REQUEST_TIMEOUT_MS - (Date.now() - startedAt);
    if (!this.isCurrent(generation, signal)) return { cancelled: true };
    let connection: LocalConnection;
    try {
      connection = await readLocalConnection(this.options);
    } catch {
      if (!this.isCurrent(generation, signal)) return { cancelled: true };
      return { failure: "runtime-unavailable", offline: true };
    }
    const identity = JSON.stringify([connection.origin, connection.token, connection.pid]);
    if (!this.isCurrent(generation, signal)) return { cancelled: true };
    let ticket: string;
    try {
      ticket = await this.requestTicket(connection, remaining(), signal);
    } catch (error) {
      if (!this.isCurrent(generation, signal)) return { cancelled: true };
      if (error instanceof T3UsageCredentialError) return { failure: "credential-rejected", offline: true, identity };
      return { failure: isTimeout(error) ? "timeout" : "invalid-response", offline: false, identity };
    }
    if (!this.isCurrent(generation, signal)) return { cancelled: true };
    try {
      const providers = await this.requestProviders(connection.origin, ticket, remaining(), signal);
      if (!this.isCurrent(generation, signal)) return { cancelled: true };
      return { snapshots: normalizeProviders(providers), identity, readyAt: Date.now() };
    } catch (error) {
      if (!this.isCurrent(generation, signal)) return { cancelled: true };
      return { failure: isTimeout(error) ? "timeout" : "invalid-response", offline: false, identity };
    }
  }

  private async pollRemote(generation: number, signal: AbortSignal): Promise<RemotePollResult> {
    let connections: T3SshConnection[] = [];
    try {
      const config = await readPrivateConfig(this.options.configPath ?? defaultT3ConfigPath());
      connections = readSavedSshConnections(config.sshConnections).entries.map(({ connection }) => connection);
    } catch {}
    if (!this.isCurrent(generation, signal)) return { fresh: [], stale: [] };
    if (connections.length === 0) {
      this.remoteCaches.clear();
      this.remoteRejected.clear();
      this.remoteFailed = false;
      return { fresh: [], stale: [] };
    }
    const entries = connections.map((connection) => ({
      identity: JSON.stringify([connection.host, connection.environmentId, connection.token]),
      connection,
    }));
    const active = new Set(entries.map((entry) => entry.identity));
    for (const identity of this.remoteCaches.keys()) if (!active.has(identity)) this.remoteCaches.delete(identity);
    for (const identity of this.remoteRejected) if (!active.has(identity)) this.remoteRejected.delete(identity);
    const results = await Promise.all(
      entries.map(async ({ identity, connection }) => {
        try {
          if (!this.isCurrent(generation, signal))
            return { identity, snapshots: undefined, fresh: false as const, rejected: false };
          const config = await t3SshRequest(connection.host, { ...connection, usage: true }, signal);
          if (!this.isCurrent(generation, signal))
            return { identity, snapshots: undefined, fresh: false as const, rejected: false };
          const snapshots = normalizeProviders(config);
          this.remoteCaches.set(identity, { identity, snapshots, readyAt: Date.now() });
          return { identity, snapshots, fresh: true as const, rejected: false };
        } catch (error) {
          return {
            identity,
            snapshots: undefined,
            fresh: false as const,
            rejected: error instanceof T3CredentialRejectedError,
          };
        }
      }),
    );
    if (!this.isCurrent(generation, signal)) return { fresh: [], stale: [] };
    const fresh: T3UsageSnapshots[] = [];
    const stale: T3UsageSnapshots[] = [];
    const now = Date.now();
    let genericFailure = false;
    let rejectedRecovered = false;
    for (const result of results) {
      if (result.rejected) {
        this.remoteCaches.delete(result.identity);
        if (!this.remoteRejected.has(result.identity)) {
          this.remoteRejected.add(result.identity);
          this.log("T3 usage over SSH unavailable: credential rejected; reconnect with npm run connect:t3:ssh.");
        }
        continue;
      }
      if (result.fresh) {
        if (this.remoteRejected.delete(result.identity)) rejectedRecovered = true;
        fresh.push(result.snapshots);
        continue;
      }
      genericFailure = true;
      const cached = this.remoteCaches.get(result.identity);
      if (!cached) continue;
      if (now - cached.readyAt > FRESH_MS) {
        this.remoteCaches.delete(result.identity);
        continue;
      }
      stale.push(cached.snapshots);
    }
    if (fresh.length > 0) {
      if (this.remoteFailed) {
        this.remoteFailed = false;
        this.log("T3 usage over SSH recovered.");
      } else if (rejectedRecovered && this.remoteRejected.size === 0) {
        this.log("T3 usage over SSH recovered.");
      }
    } else if (genericFailure && !this.remoteFailed) {
      this.remoteFailed = true;
      this.log("T3 usage over SSH unavailable: request or remote T3 server failed.");
    }
    return { fresh, stale };
  }

  private async requestTicket(connection: LocalConnection, timeoutMs: number, signal: AbortSignal): Promise<string> {
    if (timeoutMs <= 0) throw timeoutError();
    let response: Response;
    try {
      response = await fetch(`${connection.origin}/api/auth/websocket-ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${connection.token}` },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch (error) {
      if (isTimeout(error)) throw timeoutError();
      throw new Error("Ticket request failed");
    }
    if (response.status === 401 || response.status === 403) {
      await cancelResponseBody(response);
      throw new T3UsageCredentialError();
    }
    if (!response.ok) {
      await cancelResponseBody(response);
      throw new Error("Ticket request failed");
    }
    let body: unknown;
    try {
      const text = await readBoundedResponseBody(response, MAX_TICKET_BYTES, {
        checkContentLength: false,
        tooLargeMessage: "Ticket response too large",
      });
      if (text === null) throw new Error("Empty ticket response");
      body = JSON.parse(text);
    } catch (error) {
      if (isTimeout(error)) throw timeoutError();
      throw new Error("Ticket request failed");
    }
    if (!body || typeof body !== "object" || typeof (body as { ticket?: unknown }).ticket !== "string")
      throw new Error("Ticket request failed");
    const ticket = (body as { ticket: string }).ticket;
    if (!ticket) throw new Error("Ticket request failed");
    return ticket;
  }

  private requestProviders(origin: string, ticket: string, timeoutMs: number, signal: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (timeoutMs <= 0) {
        reject(timeoutError());
        return;
      }
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      let settled = false;
      let socket: WebSocket | undefined;
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        fail(abortError());
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          socket?.terminate();
        } catch {}
        reject(error);
      };
      const url = new URL("/ws", origin.replace(/^http:/u, "ws:"));
      url.searchParams.set("orchestrationProtocol", "2");
      url.searchParams.set("wsTicket", ticket);
      socket = new WebSocket(url.toString(), { maxPayload: MAX_PAYLOAD_BYTES });
      timer = setTimeout(() => {
        fail(timeoutError());
      }, timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      socket.on("open", () => {
        if (settled || signal.aborted) return;
        try {
          socket?.send(JSON.stringify({ _tag: "Request", id: "1", tag: "server.getConfig", payload: {}, headers: [] }));
        } catch {
          fail(new Error("Usage request failed"));
        }
      });
      socket.on("message", (raw) => {
        if (settled || signal.aborted) return;
        let frame: { _tag?: unknown; requestId?: unknown; exit?: unknown } | undefined;
        try {
          const parsed: unknown = JSON.parse(String(raw));
          if (parsed && typeof parsed === "object") frame = parsed as { _tag?: unknown };
        } catch {
          return;
        }
        if (!frame || frame._tag === "Ping") {
          if (frame?._tag === "Ping") {
            try {
              socket?.send(JSON.stringify({ _tag: "Pong" }));
            } catch {}
          }
          return;
        }
        if (frame._tag !== "Exit" || frame.requestId !== "1") return;
        settled = true;
        cleanup();
        closeSocket(socket);
        const exit = (frame as { exit?: unknown }).exit;
        if (!exit || typeof exit !== "object" || (exit as { _tag?: unknown })._tag !== "Success") {
          reject(new Error("Usage request failed"));
          return;
        }
        resolve((exit as { value?: unknown }).value);
      });
      socket.on("error", () => {
        fail(new Error("Usage request failed"));
      });
      socket.on("close", () => {
        fail(new Error("Usage request failed"));
      });
    });
  }

  private enterReady(): void {
    if (this.reported.size > 0) {
      this.reported.clear();
      this.log("T3 usage connection recovered.");
    }
    this.setHealth({ state: "ready", changedAt: Date.now() });
  }

  private enterOffline(reason: FailureReason): void {
    this.snapshots = {};
    this.stale = {};
    this.localCache = undefined;
    this.remoteCaches.clear();
    this.reportFailure(reason);
    this.setHealth({ state: "offline", changedAt: Date.now() });
  }

  private setDegraded(): void {
    this.setHealth({ state: "degraded", reason: "snapshot-stale", changedAt: Date.now() });
  }

  private reportFailure(reason: FailureReason): void {
    if (this.reported.has(reason)) return;
    this.reported.add(reason);
    const detail = {
      "credential-rejected": "credential rejected; reconnect with npm run connect:t3",
      "runtime-unavailable": "server is not running or its port changed",
      timeout: "request timed out",
      "invalid-response": "response is unsupported or too large",
      "unsupported-platform": "usage limits are available on macOS only",
    }[reason];
    this.log(`T3 usage connection unavailable: ${detail}.`);
  }

  private setHealth(health: HostHealth): void {
    if (this.health.state !== health.state) this.health = health;
    else if (health.state !== "ready") this.health = { ...health, changedAt: this.health.changedAt };
  }
}

class T3UsageCredentialError extends Error {
  override name = "T3UsageCredentialError";
}

function closeSocket(socket: WebSocket | undefined): void {
  if (!socket || socket.readyState === WebSocket.CLOSED) return;
  if (socket.readyState === WebSocket.OPEN) {
    const closeTimer = setTimeout(() => {
      try {
        socket.terminate();
      } catch {}
    }, SOCKET_CLOSE_TIMEOUT_MS);
    closeTimer.unref?.();
    socket.once("close", () => clearTimeout(closeTimer));
    try {
      socket.close();
    } catch {
      clearTimeout(closeTimer);
      try {
        socket.terminate();
      } catch {}
    }
    return;
  }
  try {
    socket.terminate();
  } catch {}
}

function timeoutError(): Error {
  return new DOMException("Usage request timed out", "TimeoutError");
}

function abortError(): Error {
  return new DOMException("Usage request aborted", "AbortError");
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

function normalizeProviders(value: unknown): T3UsageSnapshots {
  if (!value || typeof value !== "object" || !Array.isArray((value as { providers?: unknown }).providers))
    throw new Error("Usage response is unsupported");
  const snapshots: T3UsageSnapshots = {};
  let invalid = false;
  for (const entry of (value as { providers: unknown[] }).providers) {
    const normalized = normalizeProvider(entry);
    if (normalized === "invalid") invalid = true;
    else if (normalized) snapshots[normalized.key] = normalized.snapshot;
  }
  if (invalid && Object.keys(snapshots).length === 0) throw new Error("Usage response is unsupported");
  return snapshots;
}

function hasWindows(snapshots: T3UsageSnapshots): boolean {
  return Object.values(snapshots).some((snapshot) => snapshot.windows.length > 0);
}

function sameSnapshots(left: T3UsageSnapshots, right: T3UsageSnapshots): boolean {
  const keys = Object.keys(left) as T3UsageProvider[];
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

function resolveUsage(
  fresh: T3UsageSnapshots[],
  cached: T3UsageSnapshots[],
): {
  snapshots: T3UsageSnapshots;
  stale: T3UsageStale;
} {
  const snapshots: T3UsageSnapshots = {};
  const stale: T3UsageStale = {};
  const apply = (source: T3UsageSnapshots, sourceStale: boolean) => {
    for (const [key, snapshot] of Object.entries(source) as [T3UsageProvider, UsageSnapshot][]) {
      const kept = snapshots[key];
      if (kept && (kept.windows.length > 0 || snapshot.windows.length === 0)) continue;
      snapshots[key] = snapshot;
      if (sourceStale) stale[key] = true;
      else delete stale[key];
    }
  };
  for (const source of fresh) apply(source, false);
  for (const source of cached) apply(source, true);
  return { snapshots, stale };
}

function normalizeProvider(entry: unknown): { key: T3UsageProvider; snapshot: UsageSnapshot } | "invalid" | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  if (typeof record.driver !== "string") return null;
  const key = Object.hasOwn(DRIVERS, record.driver) ? DRIVERS[record.driver] : undefined;
  if (!key) return null;
  if (record.usageLimits == null || typeof record.usageLimits !== "object") return null;
  const limits = record.usageLimits as Record<string, unknown>;
  const observedAt = parseTime(limits.checkedAt) ?? Date.now();
  const credits = normalizeResetCredits(limits.resetCredits);
  if (limits.unavailable != null && typeof limits.unavailable === "object")
    return {
      key,
      snapshot: { windows: [], observedAt, resetCreditsAvailable: null, resetCreditsApplicable: null },
    };
  if (!Array.isArray(limits.windows)) return "invalid";
  const windows = limits.windows.flatMap((window) => {
    const normalized = normalizeWindow(window);
    if (!normalized) return [];
    if (key !== "t3-antigravity") return [normalized];
    const antigravity = antigravityWindow(normalized);
    return antigravity ? [antigravity] : [];
  });
  return {
    key,
    snapshot: {
      windows: mostUsedPerKind(windows),
      observedAt,
      resetCreditsAvailable: credits.available,
      resetCreditsApplicable: credits.applicable,
    },
  };
}

function normalizeWindow(window: unknown): UsageWindow | null {
  if (!window || typeof window !== "object") return null;
  const record = window as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id) return null;
  if (typeof record.kind !== "string") return null;
  if (typeof record.usedPercent !== "number" || !Number.isFinite(record.usedPercent)) return null;
  const duration =
    typeof record.windowDurationMins === "number" && Number.isFinite(record.windowDurationMins)
      ? record.windowDurationMins
      : null;
  const usedPercent = clampPercent(record.usedPercent);
  return {
    id: record.id,
    kind: normalizeWindowKind(record.id, record.kind, duration),
    usedPercent,
    remainingPercent: 100 - usedPercent,
    windowDurationMins: duration,
    resetsAt: parseTime(record.resetsAt),
  };
}

/**
 * Antigravity meters the Gemini quota (`gemini-*`) and the shared Claude & GPT quota (`3p-*`)
 * separately. Gemini keeps the plain 5-hour and weekly kinds; Claude & GPT gets its own kinds.
 * The `gemini-argon-*` and `gemini-carbon-*` families are not shown.
 */
function antigravityWindow(window: UsageWindow): UsageWindow | null {
  const { id, kind } = window;
  if (id.startsWith("3p-")) {
    if (kind === "five-hour") return { ...window, kind: "five-hour-shared" };
    if (kind === "weekly") return { ...window, kind: "weekly-shared" };
    return null;
  }
  return id.startsWith("gemini-") && !id.startsWith("gemini-argon-") && !id.startsWith("gemini-carbon-")
    ? window
    : null;
}

function mostUsedPerKind(windows: UsageWindow[]): UsageWindow[] {
  const result: UsageWindow[] = [];
  for (const window of windows) {
    const index = window.kind === "other" ? -1 : result.findIndex((kept) => kept.kind === window.kind);
    if (index < 0) result.push(window);
    else if (window.usedPercent > result[index]!.usedPercent) result[index] = window;
  }
  return result;
}

function normalizeWindowKind(id: string, kind: string, durationMins: number | null): UsageWindowKind {
  if (kind === "monthly") return "monthly";
  const byDuration = usageWindowKind(durationMins);
  if (kind === "session" && byDuration === "five-hour") return "five-hour";
  if (kind === "weekly" && byDuration === "weekly") return id === "seven_day_fable" ? "weekly-fable" : "weekly";
  return "other";
}

function normalizeResetCredits(value: unknown): { available: number | null; applicable: number | null } {
  if (!value || typeof value !== "object") return { available: null, applicable: null };
  const record = value as Record<string, unknown>;
  const count = (field: string) =>
    typeof record[field] === "number" && Number.isFinite(record[field]) ? (record[field] as number) : null;
  return { available: count("availableCount"), applicable: count("applicableCount") };
}

function parseTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  return Number.isSafeInteger(at) && at > 0 ? at : null;
}
