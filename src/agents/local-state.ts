import { isAttentionStatus, isCompletionStatus, isWorkingStatus } from "./status.js";
import type { CodexHost, HostSessionPresence, MicroAgentCandidate, MicroSnapshot, RoutedAgentSlot } from "./types.js";

export type HostSnapshot = { host: CodexHost; snapshot: MicroSnapshot; observedAt: number };
type ActivityRecord = { activityAt: number; signature: string; explicit: number | null; lastSeenAt: number };
const SESSION_COMPLETION_FALLBACK_MS = 5 * 60_000;
export const MAX_ACKNOWLEDGED_COMPLETIONS = 2_048;
/** Ordered by priority: the first status present on any mirror wins. */
const ATTENTION_PRIORITY = ["attention", "approval", "awaiting-approval", "awaiting-response", "error"] as const;

export class LocalActivityIndex {
  private readonly activity = new Map<string, ActivityRecord>();
  private readonly acknowledgedCompletions = new Map<string, number>();

  merge(input: HostSnapshot | undefined, now = Date.now()): RoutedAgentSlot[] {
    if (!input) return [];
    const slots = input.snapshot.slots.map((slot, id) => {
      if (!slot.threadKey) return emptyRoutedSlot(input, slot, id);
      const key = `${input.host.hostId}:${threadIdentity(slot.threadKey)}`;
      const signature = `${slot.status}:${slot.selected}:${slot.title ?? ""}`;
      return {
        ...slot,
        ...derivedConversationIdentity(slot.threadKey),
        id,
        activityAt: this.observeActivity(key, signature, slot.activityAt, input.observedAt, now),
        host: input.host,
        sourceSlot: slot.id,
        observedAt: input.observedAt,
      };
    });
    this.pruneActivity(now);
    return slots;
  }

  mergeActiveCatalog(input: HostSnapshot | undefined, now = Date.now()): RoutedAgentSlot[] {
    if (!input) return [];
    if (input.snapshot.agentSource === "custom") return this.merge(input, now);

    const routed: RoutedAgentSlot[] = [];
    const candidates: readonly MicroAgentCandidate[] = input.snapshot.activeCatalog?.complete
      ? input.snapshot.activeCatalog.candidates
      : input.snapshot.slots.map((slot) => ({
          ...slot,
          threadKey: slot.threadKey ?? "",
          ...derivedConversationIdentity(slot.threadKey),
          catalogIndex: slot.id,
          nativeSlot: slot.id as 0 | 1 | 2 | 3 | 4 | 5,
        }));
    for (const candidate of candidates) {
      if (!candidate.threadKey) continue;
      const identity = catalogIdentity(input.host.hostId, candidate.threadKey, candidate.conversationId);
      const key = `${input.host.hostId}:catalog:${identity}`;
      const signature = `${candidate.status}:${candidate.selected}:${candidate.title ?? ""}`;
      const activityAt = this.observeActivity(key, signature, candidate.activityAt, input.observedAt, now);
      routed.push({
        id: candidate.nativeSlot ?? 0,
        threadKey: candidate.threadKey,
        conversationId: candidate.conversationId,
        title: candidate.title,
        status: candidate.status,
        selected: candidate.selected,
        activityAt,
        catalogIndex: candidate.catalogIndex,
        nativeSlot: candidate.nativeSlot,
        ownedByHost: candidate.ownedByHost,
        contextUsedPercent: candidate.contextUsedPercent,
        workStartedAt: candidate.workStartedAt,
        workStartRevision: candidate.workStartRevision,
        host: input.host,
        sourceSlot: candidate.nativeSlot ?? 0,
        observedAt: input.observedAt,
      });
    }
    this.pruneActivity(now);

    const mirrors = new Map<string, RoutedAgentSlot[]>();
    for (const slot of routed) {
      const identity = catalogIdentity(slot.host.hostId, slot.threadKey!, slot.conversationId);
      const group = mirrors.get(identity) ?? [];
      group.push(slot);
      mirrors.set(identity, group);
    }
    const sessionOwners = sessionOwnerIndex(input);
    const activeThreads = new Set([
      ...(input.snapshot.activeThreadKey ? [threadIdentity(input.snapshot.activeThreadKey)] : []),
      ...routed
        .filter((slot) => slot.selected)
        .map((slot) => slot.conversationId?.toLowerCase() ?? threadIdentity(slot.threadKey!)),
    ]);
    return [...mirrors.entries()].map(([identity, group]) =>
      mergeMirrors(
        identity,
        group,
        sessionOwners.get(identity),
        this.acknowledgedCompletions,
        activeThreads.has(identity),
      ),
    );
  }

  private observeActivity(
    key: string,
    signature: string,
    explicitValue: unknown,
    observedAt: number,
    now: number,
  ): number {
    const prior = this.activity.get(key);
    const explicit = validTimestamp(explicitValue);
    const changed = prior != null && prior.signature !== signature;
    const explicitChanged = explicit !== (prior?.explicit ?? null);
    let activityAt: number;
    if (changed) activityAt = Math.max(explicit ?? 0, observedAt);
    else if (explicitChanged) activityAt = explicit ?? prior?.activityAt ?? 0;
    else activityAt = prior?.activityAt ?? 0;
    this.activity.set(key, { activityAt, signature, explicit, lastSeenAt: now });
    return activityAt;
  }

  private pruneActivity(now: number): void {
    for (const [key, value] of this.activity) {
      if (now - value.lastSeenAt > 86_400_000) this.activity.delete(key);
    }
  }
}

function emptyRoutedSlot(input: HostSnapshot, slot: MicroSnapshot["slots"][number], id: number): RoutedAgentSlot {
  return { ...slot, id, host: input.host, sourceSlot: slot.id, observedAt: input.observedAt };
}

function acknowledgeCompletion(completions: Map<string, number>, key: string, revision: number): void {
  completions.delete(key);
  completions.set(key, revision);
  while (completions.size > MAX_ACKNOWLEDGED_COMPLETIONS) {
    const oldest = completions.keys().next();
    if (oldest.done) return;
    completions.delete(oldest.value);
  }
}

function readAcknowledgedCompletion(completions: Map<string, number>, key: string): number | undefined {
  const revision = completions.get(key);
  if (revision === undefined) return undefined;
  completions.delete(key);
  completions.set(key, revision);
  return revision;
}

export function validTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function compareOwnership(left: RoutedAgentSlot, right: RoutedAgentSlot): number {
  const ownership = Number(right.ownedByHost === true) - Number(left.ownedByHost === true);
  if (ownership) return ownership;
  const status = hostStatusPriority(right.status) - hostStatusPriority(left.status);
  if (status) return status;
  if (left.selected !== right.selected) return left.selected ? -1 : 1;
  return (right.activityAt ?? 0) - (left.activityAt ?? 0) || left.sourceSlot - right.sourceSlot;
}

function resolveMirrorStatus(
  candidates: readonly RoutedAgentSlot[],
  strongestStatus: string,
  strongestIsWorking: boolean,
  sessionStatus: HostSessionPresence["status"] | undefined,
  completionIsRecent: boolean,
  completionAcknowledged: boolean,
): string {
  const attentionStatus = ATTENTION_PRIORITY.find((status) =>
    candidates.some((candidate) => candidate.status === status),
  );
  if (attentionStatus) return attentionStatus;
  if (strongestIsWorking) return strongestStatus;
  if (sessionStatus === "working") return "working";
  if (sessionStatus === "complete" && completionIsRecent && !completionAcknowledged) {
    return isCompletionStatus(strongestStatus) ? strongestStatus : "complete";
  }
  if (completionAcknowledged) return "idle";
  return strongestStatus;
}

function mergeMirrors(
  identity: string,
  candidates: RoutedAgentSlot[],
  session: HostSessionPresence | undefined,
  acknowledgedCompletions: Map<string, number>,
  activeLocally: boolean,
): RoutedAgentSlot {
  const newestObservation = Math.max(...candidates.map((candidate) => candidate.observedAt));
  let owner = candidates[0]!;
  const explicitOwner = session && candidates.find((candidate) => candidate.ownedByHost === true);
  if (explicitOwner) owner = explicitOwner;
  else {
    for (const candidate of candidates.slice(1)) {
      if (compareOwnership(candidate, owner) < 0) owner = candidate;
    }
  }
  const strongest = [...candidates].sort(
    (left, right) =>
      mirrorStatusPriority(right.status) - mirrorStatusPriority(left.status) ||
      Number(right.selected) - Number(left.selected),
  )[0]!;
  const ownedCandidates = candidates.filter((candidate) => candidate.ownedByHost === true);
  const recencyCandidates = ownedCandidates.length ? ownedCandidates : candidates;
  const sessionStatus = session?.status;
  const completionRevision = session?.completionRevision;
  const completionKey = session ? `${owner.host.hostId}:${identity}` : identity;
  const strongestIsWorking = isWorkingStatus(strongest.status);
  if (sessionStatus === "complete" && completionRevision != null && activeLocally && !strongestIsWorking) {
    acknowledgeCompletion(acknowledgedCompletions, completionKey, completionRevision);
  }
  const completionAcknowledged =
    sessionStatus === "complete" &&
    completionRevision != null &&
    readAcknowledgedCompletion(acknowledgedCompletions, completionKey) === completionRevision;
  const completionIsRecent =
    sessionStatus === "complete" &&
    session != null &&
    newestObservation - session.activityAt <= SESSION_COMPLETION_FALLBACK_MS;
  const status = resolveMirrorStatus(
    candidates,
    strongest.status,
    strongestIsWorking,
    sessionStatus,
    completionIsRecent,
    completionAcknowledged,
  );
  const contextCandidate =
    candidates.find((candidate) => candidate.ownedByHost === true && candidate.contextUsedPercent != null) ??
    candidates.find((candidate) => candidate.contextUsedPercent != null);
  const workStartOwner =
    session ??
    candidates.find(
      (candidate) =>
        candidate.ownedByHost === true &&
        !candidate.threadKey?.includes(TEMPORARY_THREAD_MARKER) &&
        (candidate.conversationId?.toLowerCase() === identity || threadIdentity(candidate.threadKey!) === identity) &&
        candidate.workStartedAt != null &&
        candidate.workStartRevision != null,
    );
  const titleCandidate = candidates.find((candidate) => hasVisibleTitle(candidate.title));
  return {
    ...owner,
    ownedByHost: session ? true : owner.ownedByHost,
    title: hasVisibleTitle(owner.title) ? owner.title : (titleCandidate?.title ?? null),
    status,
    selected: candidates.some((candidate) => candidate.selected),
    contextUsedPercent: session?.contextUsedPercent ?? contextCandidate?.contextUsedPercent,
    workStartedAt: workStartOwner?.workStartedAt,
    workStartRevision: workStartOwner?.workStartRevision,
    activityAt: Math.max(session?.activityAt ?? 0, ...recencyCandidates.map((candidate) => candidate.activityAt ?? 0)),
    observedAt: newestObservation,
  };
}

function sessionOwnerIndex(input: HostSnapshot): Map<string, HostSessionPresence> {
  const owners = new Map<string, HostSessionPresence>();
  for (const session of input.snapshot.hostSessions ?? []) {
    const identity = threadIdentity(session.threadId);
    const prior = owners.get(identity);
    if (!prior || session.activityAt > prior.activityAt) owners.set(identity, session);
  }
  return owners;
}

function hostStatusPriority(status: string): number {
  if (isWorkingStatus(status) || isAttentionStatus(status)) return 3;
  if (isCompletionStatus(status) || status === "error") return 2;
  if (status === "idle") return 1;
  return 0;
}

function mirrorStatusPriority(status: string): number {
  if (isWorkingStatus(status) || isAttentionStatus(status)) return 4;
  if (status === "unread" || status === "error") return 3;
  if (isCompletionStatus(status)) return 2;
  if (status === "idle") return 1;
  return 0;
}
const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEMPORARY_THREAD_MARKER = "client-new-thread";

export function threadIdentity(value: string): string {
  if (value.toLowerCase().includes(TEMPORARY_THREAD_MARKER)) return value;
  return value.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)?.[0]?.toLowerCase() ?? value;
}

function derivedConversationIdentity(threadKey: string | null): { conversationId?: string } {
  if (!threadKey || threadKey.toLowerCase().includes(TEMPORARY_THREAD_MARKER)) return {};
  const identity = threadIdentity(threadKey);
  return BARE_UUID.test(identity) ? { conversationId: identity } : {};
}

function catalogIdentity(hostId: string, threadKey: string, conversationId?: string): string {
  return conversationId?.toLowerCase() ?? `${hostId}:exact:${threadKey.toLowerCase()}`;
}

function hasVisibleTitle(title: string | null | undefined): boolean {
  return Boolean(title?.trim());
}
