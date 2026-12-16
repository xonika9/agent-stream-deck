import type { CodexHost, HostHealth, RoutedAgentSlot, TaskSource, TaskSourceSet } from "#agents";
import { shouldCollectOpenCode, toTaskSourceSet } from "#agents";
import { taskIdentity } from "./collection-utils.js";
import { foregroundOpenCode } from "./open.js";
import { getOrCreateOpenCodeIdentitySecret } from "./secret.js";
import { OpenCodeCollector, type OpenCodeCollectorSnapshot, type OpenCodeTask } from "./collector.js";

const PREPARATION_RETRY_MS = 30_000;

export class OpenCodeSource {
  openCodeSlots: RoutedAgentSlot[] = [];
  openCodeHealth: HostHealth = { state: "connecting", reason: "awaiting-snapshot", changedAt: Date.now() };
  openCodeCollector?: OpenCodeCollector;
  private openCodeDemandGeneration = 0;
  private preparation?: Promise<void>;
  private preparationFailedAt?: number;
  private identitySecretPreparation?: Promise<Buffer>;
  private localHost?: CodexHost;
  private demanded = false;
  // The T3 Code source shows these tasks itself; a second key would open the wrong application.
  private hideT3Tasks = false;
  private readonly listeners = new Set<() => void>();
  private unsubscribeCollector?: () => void;

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  constructor(
    private readonly log: (message: string) => void,
    private readonly foreground = foregroundOpenCode,
  ) {}

  stop(): void {
    this.demanded = false;
    this.openCodeDemandGeneration++;
    this.preparation = undefined;
    this.preparationFailedAt = undefined;
    this.unsubscribeCollector?.();
    this.unsubscribeCollector = undefined;
    const collector = this.openCodeCollector;
    this.openCodeCollector = undefined;
    this.openCodeSlots = [];
    this.openCodeHealth = { state: "connecting", reason: "awaiting-snapshot", changedAt: Date.now() };
    this.notify();
    void collector?.stop();
  }

  async open(assignment: RoutedAgentSlot, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    const collector = this.openCodeCollector;
    const generation = this.openCodeDemandGeneration;
    await this.foreground();
    if (signal.aborted || generation !== this.openCodeDemandGeneration || collector !== this.openCodeCollector)
      return false;
    const separator = assignment.threadKey?.indexOf("\0") ?? -1;
    if (!collector || separator <= 0 || !assignment.threadKey || assignment.activityAt === undefined) return false;
    // A working slot's activityAt is its start time and can equal a same-time completion's terminalAt.
    if (assignment.status !== "complete" && assignment.status !== "error") return false;
    const connectionId = assignment.threadKey.slice(0, separator);
    const sessionId = assignment.threadKey.slice(separator + 1);
    if (!collector.acknowledgeTask(connectionId, sessionId, assignment.activityAt)) return false;
    void collector.publishTaskViewed(connectionId, sessionId).catch(() => undefined);
    return true;
  }

  async syncDemand(
    taskSource: TaskSourceSet | TaskSource,
    host: CodexHost | undefined,
    stopped: boolean,
  ): Promise<void> {
    const demanded = !stopped && shouldCollectOpenCode(toTaskSourceSet(taskSource), process.platform);
    const wasDemanded = this.demanded;
    this.demanded = demanded;
    this.hideT3Tasks = toTaskSourceSet(taskSource).has("T3 Code");
    this.localHost = host;
    if (demanded && this.preparation) return this.preparation;
    if (demanded && this.openCodeCollector) {
      this.refreshOpenCodeSnapshot();
      return;
    }
    if (!demanded) {
      if (
        !wasDemanded &&
        !this.openCodeCollector &&
        !this.preparation &&
        this.openCodeSlots.length === 0 &&
        this.openCodeHealth.state === "connecting" &&
        this.openCodeHealth.reason === "awaiting-snapshot"
      )
        return;
    } else if (this.preparationFailedAt !== undefined && Date.now() - this.preparationFailedAt < PREPARATION_RETRY_MS) {
      return;
    }
    const generation = ++this.openCodeDemandGeneration;
    if (!demanded) {
      this.preparation = undefined;
      this.preparationFailedAt = undefined;
      this.unsubscribeCollector?.();
      this.unsubscribeCollector = undefined;
      const collector = this.openCodeCollector;
      this.openCodeCollector = undefined;
      this.openCodeSlots = [];
      this.openCodeHealth = { state: "connecting", reason: "awaiting-snapshot", changedAt: Date.now() };
      this.notify();
      await collector?.stop();
      return;
    }
    this.openCodeHealth = { state: "connecting", reason: "awaiting-snapshot", changedAt: Date.now() };
    const pending = this.prepareOpenCode(generation);
    this.preparation = pending;
    try {
      await pending;
    } finally {
      if (this.preparation === pending) this.preparation = undefined;
    }
  }

  private async prepareOpenCode(generation: number): Promise<void> {
    try {
      // A cancelled generation may still be writing its new secret; renewed demand joins that write.
      this.identitySecretPreparation ??= getOrCreateOpenCodeIdentitySecret();
      const secretPreparation = this.identitySecretPreparation;
      let secret: Buffer;
      try {
        secret = await secretPreparation;
      } finally {
        if (this.identitySecretPreparation === secretPreparation) this.identitySecretPreparation = undefined;
      }
      if (generation !== this.openCodeDemandGeneration || !this.demanded) return;
      const collector = new OpenCodeCollector({ identitySecret: secret });
      this.openCodeCollector = collector;
      this.unsubscribeCollector = collector.subscribe(() => {
        if (generation !== this.openCodeDemandGeneration || !this.demanded || this.openCodeCollector !== collector)
          return;
        this.applyOpenCodeSnapshot(collector.snapshot());
        this.notify();
      });
      const snapshot = await collector.start();
      if (generation !== this.openCodeDemandGeneration || !this.demanded) {
        if (this.openCodeCollector === collector) this.openCodeCollector = undefined;
        await collector.stop();
        return;
      }
      this.preparationFailedAt = undefined;
      this.applyOpenCodeSnapshot(snapshot);
      this.notify();
    } catch {
      if (generation !== this.openCodeDemandGeneration) return;
      const collector = this.openCodeCollector;
      this.openCodeCollector = undefined;
      await collector?.stop();
      if (generation !== this.openCodeDemandGeneration) return;
      this.preparationFailedAt = Date.now();
      this.openCodeSlots = [];
      this.openCodeHealth = { state: "degraded", reason: "native-signals-unavailable", changedAt: Date.now() };
      this.unsubscribeCollector?.();
      this.unsubscribeCollector = undefined;
      this.notify();
      this.log("OpenCode collector is unavailable.");
    }
  }

  refreshOpenCodeSnapshot(): void {
    const collector = this.openCodeCollector;
    if (!collector) return;
    this.applyOpenCodeSnapshot(collector.snapshot());
  }

  private applyOpenCodeSnapshot(snapshot: OpenCodeCollectorSnapshot): void {
    if (!this.localHost || snapshot.observedAt === 0) return;
    const healthy = snapshot.connections.some(
      (connection) => connection.health === "ready" || connection.health === "capacity-exceeded",
    );
    const observedAt = snapshot.observedAt || Date.now();
    this.openCodeHealth = healthy
      ? { state: "ready", changedAt: observedAt }
      : { state: "degraded", reason: "native-signals-unavailable", changedAt: observedAt };
    this.openCodeSlots = snapshot.connections
      .flatMap((connection) => connection.tasks.map((task) => ({ task, observedAt: connection.observedAt })))
      .filter(({ task }) => !this.hideT3Tasks || !task.startedByT3)
      .map(({ task, observedAt: connectionObservedAt }, sourceSlot) =>
        openCodeTaskSlot(task, sourceSlot, connectionObservedAt, this.localHost!),
      );
  }
}

export function openCodeTaskSlot(
  task: OpenCodeTask,
  sourceSlot: number,
  observedAt: number,
  host: CodexHost,
): RoutedAgentSlot {
  const identity = taskIdentity(task.connectionId, task.sessionId);
  return {
    id: sourceSlot,
    sourceSlot,
    catalogIndex: sourceSlot,
    taskSource: "opencode",
    host,
    threadKey: identity,
    conversationId: identity,
    title: task.displayTitle ?? task.label,
    status: task.status,
    selected: false,
    activityAt: task.terminalAt ?? task.workStartedAt,
    workStartedAt: task.workStartedAt,
    workStartRevision: task.workStartRevision,
    observedAt,
  };
}
