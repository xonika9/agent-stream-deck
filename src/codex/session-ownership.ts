import { constants, type Stats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isAttentionStatus, isCompletionStatus, type HostSessionPresence, type MicroSnapshot } from "#agents";

const SESSION_FILENAME = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const THREAD_KEY = /(?:^|:)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const TEMPORARY_THREAD_MARKER = "client-new-thread";
const COMPLETION_FRESHNESS_MS = 5 * 60_000;
const SESSION_ACTIVITY_WINDOW_MS = 15 * 60_000;
const WORK_START_RETENTION_MS = 24 * 60 * 60_000;
const MAX_RETAINED_WORK_STARTS = 512;
const MAX_CACHED_SESSION_STATUSES = 512;
const MAX_CONCURRENT_ROLLOUT_READS = 16;

type SessionStatus = Pick<
  HostSessionPresence,
  "status" | "completionRevision" | "contextUsedPercent" | "workStartedAt" | "workStartRevision"
> & { activityAt?: number };
type CachedSessionStatus = { signature: string; status: SessionStatus };

type WorkStartPair = { workStartedAt: number; workStartRevision: number };
type WorkStartRecord = WorkStartPair & { lastSeenAt: number };

export class CodexSessionOwnershipIndex {
  private sessionIds = new Set<string>();
  private recentSessions: HostSessionPresence[] = [];
  private trackedSessionPresence = new Map<string, HostSessionPresence>();
  private acknowledgedCompletions = new Map<string, number>();
  private contextParsedSessions = new Set<string>();
  private attemptedContextSessions = new Set<string>();
  private retainedWorkStarts = new Map<string, WorkStartRecord>();
  private parsedSessionStatuses = new Map<string, CachedSessionStatus>();
  private refreshedAt = 0;
  private refreshInFlight?: Promise<void>;

  constructor(
    private readonly roots = defaultSessionRoots(),
    private readonly refreshIntervalMs = 5_000,
  ) {}

  /** Retire in-flight work while retaining this process's committed observations. */
  fork(): CodexSessionOwnershipIndex {
    const next = new CodexSessionOwnershipIndex([...this.roots], this.refreshIntervalMs);
    next.sessionIds = new Set(this.sessionIds);
    next.recentSessions = this.recentSessions.map((session) => ({ ...session }));
    next.trackedSessionPresence = new Map(
      [...this.trackedSessionPresence].map(([id, session]) => [id, { ...session }]),
    );
    next.acknowledgedCompletions = new Map(this.acknowledgedCompletions);
    next.contextParsedSessions = new Set(this.contextParsedSessions);
    next.attemptedContextSessions = new Set(this.attemptedContextSessions);
    next.retainedWorkStarts = new Map([...this.retainedWorkStarts].map(([id, record]) => [id, { ...record }]));
    next.parsedSessionStatuses = new Map(
      [...this.parsedSessionStatuses].map(([path, entry]) => [path, { ...entry, status: { ...entry.status } }]),
    );
    next.refreshedAt = this.refreshedAt;
    return next;
  }

  async annotate(snapshot: MicroSnapshot, now = Date.now()): Promise<MicroSnapshot> {
    const trackedSessions = new Set(
      snapshot.slots
        .map((slot) => sessionIdFromThreadKey(slot.threadKey))
        .filter((sessionId): sessionId is string => sessionId != null),
    );
    const activeSessionId = sessionIdFromThreadKey(snapshot.activeThreadKey ?? null);
    if (activeSessionId) trackedSessions.add(activeSessionId);
    for (const candidate of snapshot.activeCatalog?.candidates ?? []) {
      if (candidate.conversationId && candidate.status !== "idle" && candidate.status !== "off") {
        trackedSessions.add(candidate.conversationId.toLowerCase());
      }
    }
    await this.refreshIfNeeded(now, trackedSessions);
    const selectedSessions = new Set(
      snapshot.slots
        .filter((slot) => slot.selected)
        .map((slot) => sessionIdFromThreadKey(slot.threadKey))
        .filter((sessionId): sessionId is string => sessionId != null),
    );
    if (activeSessionId) selectedSessions.add(activeSessionId);
    for (const candidate of snapshot.activeCatalog?.candidates ?? []) {
      if (candidate.selected && candidate.conversationId) selectedSessions.add(candidate.conversationId.toLowerCase());
    }
    for (const session of this.trackedSessionPresence.values()) {
      if (
        session.status === "complete" &&
        session.completionRevision != null &&
        selectedSessions.has(session.threadId)
      ) {
        this.acknowledgedCompletions.set(session.threadId, session.completionRevision);
      }
    }
    const allVisibleSessions = new Map(
      [...this.trackedSessionPresence.values()].map((session) => [session.threadId, this.visibleSession(session, now)]),
    );
    const publicVisibleSessions = this.recentSessions.map(
      (session) => allVisibleSessions.get(session.threadId) ?? this.visibleSession(session, now),
    );
    return {
      ...snapshot,
      hostSessions: publicVisibleSessions,
      activeCatalog: snapshot.activeCatalog && {
        ...snapshot.activeCatalog,
        candidates: snapshot.activeCatalog.candidates.map((candidate) => {
          const sessionId = candidate.conversationId?.toLowerCase();
          const session = sessionId ? allVisibleSessions.get(sessionId) : undefined;
          const ownedByHost = sessionId != null && this.sessionIds.has(sessionId);
          return {
            ...candidate,
            ...ownedSessionFields(candidate.status, session, ownedByHost, this.workingIsStale(sessionId, now)),
          };
        }),
      },
      slots: snapshot.slots.map((slot) => {
        const sessionId = sessionIdFromThreadKey(slot.threadKey);
        const session = sessionId ? allVisibleSessions.get(sessionId) : undefined;
        const ownedByHost = sessionId != null && this.sessionIds.has(sessionId);
        return {
          ...slot,
          ...ownedSessionFields(slot.status, session, ownedByHost, this.workingIsStale(sessionId, now)),
        };
      }),
    };
  }

  /** null explicitly forbids deriving an identity from a temporary catalog key. */
  markOpened(threadKey: string, trustedConversationId?: string | null): void {
    if (trustedConversationId === null) return;
    const normalizedTrusted = trustedConversationId?.toLowerCase();
    const sessionId =
      normalizedTrusted && sessionIdFromThreadKey(normalizedTrusted) === normalizedTrusted
        ? normalizedTrusted
        : trustedConversationId === undefined
          ? sessionIdFromThreadKey(threadKey)
          : null;
    if (!sessionId) return;
    const session = this.trackedSessionPresence.get(sessionId);
    if (session?.status === "complete" && session.completionRevision != null) {
      this.acknowledgedCompletions.set(sessionId, session.completionRevision);
    }
  }

  private async refreshIfNeeded(now: number, trackedSessions: Set<string>): Promise<void> {
    const plannedRefresh = now - this.refreshedAt >= this.refreshIntervalMs;
    const needsContext = [...trackedSessions].some(
      (sessionId) => !this.contextParsedSessions.has(sessionId) && !this.attemptedContextSessions.has(sessionId),
    );
    if (!plannedRefresh && !needsContext) return;
    if (this.refreshInFlight) return this.refreshInFlight;
    const pending = this.refresh(now, trackedSessions);
    this.refreshInFlight = pending;
    try {
      await pending;
    } finally {
      if (this.refreshInFlight === pending) this.refreshInFlight = undefined;
    }
  }

  private async refresh(now: number, trackedSessions: Set<string>): Promise<void> {
    const next = new Set<string>();
    const sessionFiles: Array<{ threadId: string; path: string }> = [];
    const files: Array<{ threadId: string; path: string; activityAt: number; signature: string }> = [];
    for (const [rootIndex, root] of this.roots.entries()) {
      try {
        const entries = await readdir(root, { recursive: true, withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const sessionId = sessionIdFromRolloutFilename(entry.name);
          if (!sessionId) continue;
          next.add(sessionId);
          sessionFiles.push({ threadId: sessionId, path: join(entry.parentPath, entry.name) });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
        const containedArchiveFailure = rootIndex > 0 && (code === "ENOTDIR" || code === "EACCES" || code === "EPERM");
        if (!containedArchiveFailure) throw error;
      }
    }
    for (let index = 0; index < sessionFiles.length; index += 32) {
      const batch = sessionFiles.slice(index, index + 32);
      const resolved = await Promise.all(
        batch.map(async ({ threadId, path }) => {
          try {
            const info = await lstat(path);
            if (!info.isFile()) return null;
            return { threadId, path, activityAt: info.mtimeMs, signature: sessionFileSignature(info) };
          } catch {
            return null;
          }
        }),
      );
      files.push(...resolved.filter((value): value is NonNullable<typeof value> => value != null));
    }
    const uniqueRecent = new Map<string, (typeof files)[number]>();
    for (const file of files.sort((left, right) => right.activityAt - left.activityAt)) {
      if (!uniqueRecent.has(file.threadId)) uniqueRecent.set(file.threadId, file);
    }
    const uniqueFiles = [...uniqueRecent.values()];
    const recent = uniqueFiles.slice(0, 128);
    const recentIds = new Set(recent.map((file) => file.threadId));
    const trackedExtra = uniqueFiles.filter(
      (file) => trackedSessions.has(file.threadId) && !recentIds.has(file.threadId),
    );
    const filesToRead = [...recent, ...trackedExtra];
    const contextParsed = new Set<string>();
    const nextParsedStatuses = new Map<string, CachedSessionStatus>();
    const retainedWorkStarts = new Map(this.retainedWorkStarts);
    const presence: HostSessionPresence[] = [];
    for (let index = 0; index < filesToRead.length; index += MAX_CONCURRENT_ROLLOUT_READS) {
      const batch = filesToRead.slice(index, index + MAX_CONCURRENT_ROLLOUT_READS);
      const batchPresence = await Promise.all(
        batch.map(async ({ threadId, path, activityAt: fileActivityAt, signature }) => {
          const shouldRead = now - fileActivityAt <= SESSION_ACTIVITY_WINDOW_MS || trackedSessions.has(threadId);
          let recentStatus: SessionStatus = { status: "idle" };
          if (shouldRead) {
            const cached = this.parsedSessionStatuses.get(path);
            const parsed = cached?.signature === signature ? cached : await readRecentSessionStatus(path);
            if (parsed) {
              recentStatus = parsed.status;
              if (parsed.signature === signature && nextParsedStatuses.size < MAX_CACHED_SESSION_STATUSES) {
                nextParsedStatuses.set(path, parsed);
              }
            }
          }
          if (shouldRead) contextParsed.add(threadId);
          const { activityAt, ...status } = recentStatus;
          const observedWorkStart = workStartFields(recentStatus);
          const prior = retainedWorkStarts.get(threadId);
          if (observedWorkStart && (prior == null || observedWorkStart.workStartRevision >= prior.workStartRevision)) {
            retainedWorkStarts.set(threadId, { ...observedWorkStart, lastSeenAt: now });
          }
          const retained = retainedWorkStarts.get(threadId);
          const workStart =
            retained && now - retained.lastSeenAt <= WORK_START_RETENTION_MS ? workStartFields(retained) : null;
          return { threadId, activityAt: activityAt ?? fileActivityAt, ...status, ...(workStart ?? {}) };
        }),
      );
      presence.push(...batchPresence);
    }
    this.sessionIds = next;
    this.retainedWorkStarts = retainedWorkStarts;
    this.trackedSessionPresence = new Map(presence.map((session) => [session.threadId, session]));
    this.parsedSessionStatuses = nextParsedStatuses;
    this.recentSessions = recent.map((file) => this.trackedSessionPresence.get(file.threadId)!);
    this.contextParsedSessions = contextParsed;
    this.attemptedContextSessions = new Set(trackedSessions);
    const currentIds = new Set(this.trackedSessionPresence.keys());
    for (const threadId of this.acknowledgedCompletions.keys()) {
      if (!currentIds.has(threadId)) this.acknowledgedCompletions.delete(threadId);
    }
    for (const [threadId, retained] of this.retainedWorkStarts) {
      if (now - retained.lastSeenAt > WORK_START_RETENTION_MS) this.retainedWorkStarts.delete(threadId);
    }
    if (this.retainedWorkStarts.size > MAX_RETAINED_WORK_STARTS) {
      const oldest = [...this.retainedWorkStarts.entries()]
        .sort((left, right) => left[1].lastSeenAt - right[1].lastSeenAt)
        .slice(0, this.retainedWorkStarts.size - MAX_RETAINED_WORK_STARTS);
      for (const [threadId] of oldest) this.retainedWorkStarts.delete(threadId);
    }
    this.refreshedAt = now;
  }

  private visibleSession(session: HostSessionPresence, now: number): HostSessionPresence {
    const completionIsAcknowledged =
      session.status === "complete" &&
      session.completionRevision != null &&
      this.acknowledgedCompletions.get(session.threadId) === session.completionRevision;
    const completionIsStale = session.status === "complete" && now - session.activityAt > COMPLETION_FRESHNESS_MS;
    return {
      ...session,
      status:
        completionIsAcknowledged || completionIsStale || this.workingIsStale(session.threadId, now)
          ? "idle"
          : session.status,
    };
  }

  /** A crashed or killed turn never writes its end record, so old unfinished work is no longer evidence. */
  private workingIsStale(sessionId: string | null | undefined, now: number): boolean {
    const session = sessionId ? this.trackedSessionPresence.get(sessionId) : undefined;
    return session?.status === "working" && now - session.activityAt > SESSION_ACTIVITY_WINDOW_MS;
  }
}

export function sessionIdFromRolloutFilename(filename: string): string | null {
  return filename.match(SESSION_FILENAME)?.[1]?.toLowerCase() ?? null;
}

export function sessionIdFromThreadKey(threadKey: string | null): string | null {
  if (!threadKey || threadKey.toLowerCase().includes(TEMPORARY_THREAD_MARKER)) return null;
  return threadKey.match(THREAD_KEY)?.[1]?.toLowerCase() ?? null;
}

function defaultSessionRoots(): string[] {
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  return [join(codexHome, "sessions"), join(codexHome, "archived_sessions")];
}

function sessionFileSignature(info: Stats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

const EVENT_RECORD_MARKER = Buffer.from('"event_msg"');
const RESPONSE_RECORD_MARKER = Buffer.from('"response_item"');
const USER_MESSAGE_MARKER = Buffer.from('"user_message"');
const TOKEN_COUNT_MARKER = Buffer.from('"token_count"');
const STATE_RECORD_MARKERS = [EVENT_RECORD_MARKER, RESPONSE_RECORD_MARKER];

type SessionTailLine = { start: number; end: number };
type SessionTailEvent = {
  type?: string;
  timestamp?: string;
  payload?: { type?: string; role?: string };
};
type SessionTailState = {
  lifecycle?: "idle" | "working" | "complete";
  completionRevision?: number;
  activityAt?: number;
  workStartedAt?: number;
  workStartRevision?: number;
};

function createMarkedLineScanner(
  buffer: Buffer,
  markers: readonly Buffer[],
  minimumStart: number,
): (position: number) => SessionTailLine | null {
  const lastFound = new Array<number>(markers.length).fill(Number.POSITIVE_INFINITY);
  return (position: number): SessionTailLine | null => {
    if (position <= minimumStart) return null;
    let markerAt = -1;
    for (let index = 0; index < markers.length; index++) {
      let found = lastFound[index]!;
      if (found >= position) {
        found = buffer.lastIndexOf(markers[index]!, position - 1);
        lastFound[index] = found;
      }
      if (found > markerAt) markerAt = found;
    }
    if (markerAt < minimumStart) return null;
    const start = markerAt === 0 ? 0 : buffer.lastIndexOf(0x0a, markerAt - 1) + 1;
    const newline = buffer.indexOf(0x0a, markerAt);
    return { start, end: newline < 0 ? buffer.length : newline };
  };
}

function parseTailLine(buffer: Buffer, line: SessionTailLine): SessionTailEvent | null {
  try {
    return JSON.parse(buffer.toString("utf8", line.start, line.end)) as SessionTailEvent;
  } catch {
    return null;
  }
}

function classifyTailLine(event: SessionTailEvent | null, line: SessionTailLine, baseOffset: number): SessionTailState {
  if (!event) return {};
  const eventType = event.type === "event_msg" ? event.payload?.type : undefined;
  const responseType = event.type === "response_item" ? event.payload?.type : undefined;
  const eventTime = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
  if (eventType === "user_message" && Number.isFinite(eventTime) && eventTime > 0) {
    return { workStartedAt: eventTime, workStartRevision: baseOffset + line.start };
  }
  if (eventType === "task_started" || eventType === "agent_reasoning" || eventType === "function_call") {
    return { lifecycle: "working", ...(Number.isFinite(eventTime) ? { activityAt: eventTime } : {}) };
  }
  if (eventType === "task_complete") {
    return {
      lifecycle: "complete",
      completionRevision: baseOffset + line.start,
      ...(Number.isFinite(eventTime) ? { activityAt: eventTime } : {}),
    };
  }
  if (eventType === "turn_aborted") return { lifecycle: "idle" };
  if (
    ["reasoning", "custom_tool_call", "custom_tool_call_output", "function_call", "function_call_output"].includes(
      responseType ?? "",
    ) ||
    (responseType === "message" && event.payload?.role === "assistant")
  ) {
    // Current Codex builds record active reasoning and tool work as
    // response_item entries. Long-lived threads can push the original
    // task_started record beyond this bounded tail read.
    return { lifecycle: "working", ...(Number.isFinite(eventTime) ? { activityAt: eventTime } : {}) };
  }
  return {};
}

function firstCompleteRecordStart(buffer: Buffer, baseOffset: number): number {
  if (baseOffset === 0) return 0;
  const newline = buffer.indexOf(0x0a);
  return newline < 0 ? buffer.length : newline + 1;
}

function readTailSessionState(buffer: Buffer, baseOffset: number, minimumStart: number): SessionTailState {
  const nextStateLine = createMarkedLineScanner(buffer, STATE_RECORD_MARKERS, minimumStart);
  let lifecycle: SessionTailState["lifecycle"];
  let completionRevision: number | undefined;
  let activityAt: number | undefined;
  let stateStart = minimumStart;
  for (let position = buffer.length; lifecycle === undefined; ) {
    const line = nextStateLine(position);
    if (!line) break;
    position = line.start;
    stateStart = line.start;
    const state = classifyTailLine(parseTailLine(buffer, line), line, baseOffset);
    if (!state.lifecycle) continue;
    lifecycle = state.lifecycle;
    completionRevision = state.completionRevision;
    activityAt = state.activityAt;
  }
  if ((lifecycle === "working" || lifecycle === "complete") && activityAt == null) {
    for (let position = stateStart; ; ) {
      const line = nextStateLine(position);
      if (!line) break;
      position = line.start;
      const state = classifyTailLine(parseTailLine(buffer, line), line, baseOffset);
      if (state.lifecycle && state.activityAt != null) {
        activityAt = state.activityAt;
        break;
      }
    }
  }
  const nextUserMessageLine = createMarkedLineScanner(buffer, [USER_MESSAGE_MARKER], minimumStart);
  let workStartedAt: number | undefined;
  let workStartRevision: number | undefined;
  for (let position = buffer.length; ; ) {
    const line = nextUserMessageLine(position);
    if (!line) break;
    position = line.start;
    const state = classifyTailLine(parseTailLine(buffer, line), line, baseOffset);
    if (state.workStartedAt != null) {
      workStartedAt = state.workStartedAt;
      workStartRevision = state.workStartRevision;
      break;
    }
  }
  return { lifecycle, completionRevision, activityAt, workStartedAt, workStartRevision };
}

async function readRecentSessionStatus(path: string): Promise<CachedSessionStatus | null> {
  try {
    const noFollow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
    const nonBlocking = "O_NONBLOCK" in constants ? constants.O_NONBLOCK : 0;
    const handle = await open(path, constants.O_RDONLY | noFollow | nonBlocking);
    try {
      const info = await handle.stat();
      if (!info.isFile()) return null;
      const length = Math.min(info.size, 512 * 1024);
      const buffer = Buffer.alloc(length);
      const baseOffset = Math.max(0, info.size - length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(buffer, offset, length - offset, baseOffset + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const data = buffer.subarray(0, offset);
      const minimumStart = firstCompleteRecordStart(data, baseOffset);
      const { lifecycle, completionRevision, activityAt, workStartedAt, workStartRevision } = readTailSessionState(
        data,
        baseOffset,
        minimumStart,
      );
      const contextUsedPercent = readContextUsedPercent(data, minimumStart);
      const workStart = workStartedAt != null && workStartRevision != null ? { workStartedAt, workStartRevision } : {};
      const signature = offset === length ? sessionFileSignature(info) : "";
      if (lifecycle === "working")
        return {
          signature,
          status: {
            status: "working",
            ...(activityAt != null ? { activityAt } : {}),
            ...(contextUsedPercent != null ? { contextUsedPercent } : {}),
            ...workStart,
          },
        };
      if (lifecycle === "complete" && completionRevision != null)
        return {
          signature,
          status: {
            status: "complete",
            completionRevision,
            ...(activityAt != null ? { activityAt } : {}),
            ...(contextUsedPercent != null ? { contextUsedPercent } : {}),
            ...workStart,
          },
        };
      return {
        signature,
        status: { status: "idle", ...(contextUsedPercent != null ? { contextUsedPercent } : {}), ...workStart },
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

function workStartFields(
  value:
    | {
        workStartedAt?: number;
        workStartRevision?: number;
      }
    | undefined,
): WorkStartPair | null {
  return value?.workStartedAt != null && value.workStartRevision != null
    ? { workStartedAt: value.workStartedAt, workStartRevision: value.workStartRevision }
    : null;
}

function ownedSessionFields(
  status: string,
  session: HostSessionPresence | undefined,
  ownedByHost: boolean,
  workingIsStale: boolean,
): {
  ownedByHost: boolean;
  status: string;
  workStartedAt?: number;
  workStartRevision?: number;
  contextUsedPercent?: number;
} {
  return {
    ownedByHost,
    status: ownedByHost && session && !workingIsStale ? reconcileOwnedStatus(status, session.status) : status,
    workStartedAt: undefined,
    workStartRevision: undefined,
    ...(session?.contextUsedPercent != null ? { contextUsedPercent: session.contextUsedPercent } : {}),
    ...(workStartFields(session) ?? {}),
  };
}

function reconcileOwnedStatus(nativeStatus: string, sessionStatus: HostSessionPresence["status"]): string {
  if (isAttentionStatus(nativeStatus) || nativeStatus === "error") return nativeStatus;
  if (sessionStatus === "working") return "working";
  if (sessionStatus === "complete") return isCompletionStatus(nativeStatus) ? nativeStatus : "complete";
  return "idle";
}

function readContextUsedPercent(buffer: Buffer, minimumStart: number): number | null {
  const nextTokenCountLine = createMarkedLineScanner(buffer, [TOKEN_COUNT_MARKER], minimumStart);
  for (let position = buffer.length; ; ) {
    const line = nextTokenCountLine(position);
    if (!line) return null;
    position = line.start;
    try {
      const event = JSON.parse(buffer.toString("utf8", line.start, line.end)) as {
        type?: string;
        payload?: {
          type?: string;
          info?: { last_token_usage?: { total_tokens?: unknown }; model_context_window?: unknown };
        };
      };
      const total = event.payload?.info?.last_token_usage?.total_tokens;
      const window = event.payload?.info?.model_context_window;
      if (
        event.type === "event_msg" &&
        event.payload?.type === "token_count" &&
        typeof total === "number" &&
        Number.isFinite(total) &&
        total >= 0 &&
        typeof window === "number" &&
        Number.isFinite(window) &&
        window > 0
      ) {
        return Math.max(0, Math.min(100, Math.round((total / window) * 100)));
      }
    } catch {}
  }
}
