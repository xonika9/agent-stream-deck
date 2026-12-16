import streamDeck, { type KeyAction } from "@elgato/streamdeck";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { agentDeckStateRoot } from "../runtime/paths.js";
import { ActiveQueueRankIndex, projectActiveQueue } from "#agents";
import type { CodexSource } from "#codex";
import { readCodexBarUsage } from "#usage";
import type { OfficialKeycapId } from "#codex";
import { LocalActivityIndex } from "#agents";
import {
  renderAgentBlackKey,
  renderAgentKey,
  renderBuiltinKeycap,
  renderFallbackKeycap,
  renderHostTargetKey,
  renderImportedKeycap,
  renderRateLimitResetKey,
  renderUsageLimitKey,
  renderUsageOverviewKey,
  type BuiltinIconName,
} from "./render.js";
import { openCodexThread } from "#codex";
import type { OpenCodeSource } from "#opencode";
import type { T3CodeSource, T3UsageSnapshots, T3UsageStale } from "#t3code";
import { visualStatusFromMicro } from "#agents";
import { parseTaskSources, selectTaskCandidates, taskSourcesEqual, usesActiveQueue } from "#agents";
import type {
  HostHealth,
  MicroActionSlot,
  MicroDirection,
  MicroSnapshot,
  ReasoningAdjustment,
  RoutedAgentSlot,
  TaskSource,
  TaskSourceName,
  TaskSourceSet,
  UsageSnapshot,
  UsageSource,
  UsageWindowKind,
} from "#agents";
import {
  isT3UsageSource,
  selectAccountUsage,
  selectUsageBarWindow,
  selectUsageWindow,
  usageLabel,
  usageTheme,
  type AccountUsageSource,
  type UsageKeySettings,
} from "#usage";

export type FixedIconSource = { kind: "local"; keycapId: string } | { kind: "builtin"; name: BuiltinIconName };

const LOCAL_ICON_MAX_BYTES = 256 * 1024;
const LOCAL_ICON_ID = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const READ_CHUNK_BYTES = 64 * 1024;

async function readLocalKeycapSvg(keycapId: string): Promise<string | null> {
  if (!LOCAL_ICON_ID.test(keycapId)) return null;
  const iconRoot = join(agentDeckStateRoot(), "icons");
  const root = await realpath(iconRoot);
  const path = join(iconRoot, `${keycapId}.svg`);
  const entry = await lstat(path);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size > LOCAL_ICON_MAX_BYTES) return null;
  const resolved = await realpath(path);
  const inside = relative(root, resolved);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
  const noFollow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
  const nonBlocking = "O_NONBLOCK" in constants ? constants.O_NONBLOCK : 0;
  const handle = await open(path, constants.O_RDONLY | noFollow | nonBlocking);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > LOCAL_ICON_MAX_BYTES || before.dev !== entry.dev || before.ino !== entry.ino)
      return null;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < LOCAL_ICON_MAX_BYTES) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, LOCAL_ICON_MAX_BYTES - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const after = await handle.stat();
    if (!after.isFile() || after.size > LOCAL_ICON_MAX_BYTES || after.dev !== entry.dev || after.ino !== entry.ino)
      return null;
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

type FixedIconRegistration = { action: KeyAction<{}>; source: FixedIconSource };
type AgentRegistration = { action: KeyAction<{}>; slot: number };
type MicroActionRegistration = { action: KeyAction<{}>; slot: MicroActionSlot };
type UsageLimitRegistration = { action: KeyAction<{}>; settings: UsageKeySettings };
type UsageOverviewRegistration = { action: KeyAction<{}>; settings: UsageKeySettings };
type ActionIdentity = { id: string };
type DisplayState = {
  action: KeyAction<{}>;
  generation: number;
  revision: number;
  cleared: boolean;
  image?: string;
  /** Last agent route delivered to this registration; `null` is an explicit empty slot. */
  route?: RoutedAgentSlot | null;
};
type AgentPress = { assignment?: RoutedAgentSlot; down: Promise<void>; abort: AbortController; failed: boolean };
type AgentButton = { press?: AgentPress; active: Set<AgentPress>; tail?: Promise<void> };
type DisplayPass = { promise: Promise<void>; resolve(): void; reject(error: unknown): void };
export type AgentDisplaySettings = {
  showContextRings?: boolean;
  activeQueueEnabled?: boolean;
  taskSource?: TaskSource;
  taskSources?: TaskSourceName[];
};

type DeckControllerDependencies = {
  codex: CodexSource;
  openCode: OpenCodeSource;
  t3Code: T3CodeSource;
  t3Usage?: T3UsageSource;
};

type T3UsageSource = {
  snapshots: T3UsageSnapshots;
  stale?: T3UsageStale;
  health: HostHealth;
  refresh(): Promise<void>;
  stop(): void;
};

export class DeckController {
  private readonly agents = new Map<string, AgentRegistration>();
  private readonly microActions = new Map<string, MicroActionRegistration>();
  private readonly fixedActions = new Map<string, FixedIconRegistration>();
  private readonly keycapImages = new Map<string, Promise<string | null>>();
  private readonly displayStates = new Map<string, DisplayState>();
  private displayGeneration = 0;
  private desiredDisplayRevision = 0;
  private attemptedDisplayRevision = 0;
  private displayNeedsAll = false;
  private displayInFlight?: Promise<void>;
  private nextDisplayPass?: DisplayPass;
  private titleListener?: ReturnType<typeof streamDeck.actions.onTitleParametersDidChange>;
  private readonly hostToggleActions = new Map<string, KeyAction<{}>>();
  private readonly usageLimitActions = new Map<string, UsageLimitRegistration>();
  private readonly usageOverviewActions = new Map<string, UsageOverviewRegistration>();
  private readonly rateLimitResetActions = new Map<string, KeyAction<{}>>();
  private readonly activityIndex = new LocalActivityIndex();
  private readonly activeQueueRankIndex = new ActiveQueueRankIndex();
  private readonly agentButtons = new Map<string, AgentButton>();
  private codexBarUsage?: UsageSnapshot;
  private routedSlots: RoutedAgentSlot[] = [];
  private poll?: NodeJS.Timeout;
  private animation?: NodeJS.Timeout;
  private refreshInFlight?: Promise<void>;
  private quotaInFlight?: Promise<void>;
  private t3UsageInFlight?: Promise<void>;
  private lastT3UsagePoll = 0;
  private sourceUnsubscribes: (() => void)[] = [];
  private readonly stopListeners = new Set<() => void>();
  private projectionQueued = false;
  private codexStarted = false;
  private codexStartInFlight?: Promise<void>;
  private codexStartRetryAt = 0;
  private stopped = false;
  private animationFrame = 0;
  private lastAssignmentSignature = "";
  private lastStatusSignature = "";
  private lastLayoutSignature = "";
  private lastHostHealthSignature = "";
  private showContextRings = true;
  private activeQueueEnabled = false;
  private taskSource: TaskSourceSet = new Set(["Codex"]);

  constructor(
    private readonly sources: DeckControllerDependencies,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  private get codex(): CodexSource {
    return this.sources.codex;
  }
  private get openCode(): OpenCodeSource {
    return this.sources.openCode;
  }

  private get t3Code(): T3CodeSource {
    return this.sources.t3Code;
  }

  private get t3Usage(): T3UsageSource | undefined {
    return this.sources.t3Usage;
  }

  async start(): Promise<void> {
    const generation = ++this.displayGeneration;
    if (this.poll) clearTimeout(this.poll);
    if (this.animation) clearTimeout(this.animation);
    this.refreshInFlight = undefined;
    this.quotaInFlight = undefined;
    this.t3UsageInFlight = undefined;
    this.codexStarted = false;
    this.codexStartInFlight = undefined;
    this.codexStartRetryAt = 0;
    this.displayStates.clear();
    this.stopped = false;
    for (const unsubscribe of this.sourceUnsubscribes) unsubscribe();
    this.sourceUnsubscribes = [this.openCode, this.t3Code].map((source) =>
      source.subscribe(() => {
        if (this.isCurrentGeneration(generation)) this.requestProjection();
      }),
    );
    this.titleListener?.dispose();
    this.titleListener = streamDeck.actions.onTitleParametersDidChange((event) => {
      if (!event.payload.title) return;
      const state = this.displayStates.get(event.action.id);
      if (state?.action === event.action) {
        state.revision++;
        state.cleared = false;
        this.requestRender();
      }
    });
    await this.loadAgentDisplaySettings(generation);
    if (!this.isCurrentGeneration(generation)) return;
    void this.syncTaskSourceDemand().catch((error) =>
      streamDeck.logger.error(`Source preparation failed: ${String(error)}`),
    );
    const starting = this.startCodex(generation);
    this.refreshOwners();
    this.scheduleRefresh(generation);
    this.scheduleAnimation(generation);
    await starting;
  }

  private isCurrentGeneration(generation: number): boolean {
    return !this.stopped && generation === this.displayGeneration;
  }

  private async loadAgentDisplaySettings(generation: number): Promise<void> {
    try {
      const settings = await streamDeck.settings.getGlobalSettings<AgentDisplaySettings>();
      if (!this.isCurrentGeneration(generation)) return;
      this.showContextRings = settings.showContextRings !== false;
      this.activeQueueEnabled = settings.activeQueueEnabled === true;
      this.taskSource = parseTaskSources(settings, this.platform);
    } catch (error) {
      if (this.isCurrentGeneration(generation))
        streamDeck.logger.warn(`Agent display settings were unavailable; using defaults: ${String(error)}`);
    }
  }

  onStop(listener: () => void): () => void {
    this.stopListeners.add(listener);
    return () => this.stopListeners.delete(listener);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.displayGeneration++;
    for (const listener of this.stopListeners) listener();
    this.titleListener?.dispose();
    this.titleListener = undefined;
    this.displayStates.clear();
    for (const unsubscribe of this.sourceUnsubscribes) unsubscribe();
    this.sourceUnsubscribes = [];
    this.codexStarted = false;
    this.codexStartInFlight = undefined;
    this.codexStartRetryAt = 0;
    this.refreshInFlight = undefined;
    this.quotaInFlight = undefined;
    this.t3UsageInFlight = undefined;
    if (this.poll) clearInterval(this.poll);
    if (this.animation) clearInterval(this.animation);
    for (const button of this.agentButtons.values()) for (const press of button.active) press.abort.abort();
    this.agentButtons.clear();
    this.codex.stop();
    this.openCode.stop();
    this.t3Code.stop();
    this.t3Usage?.stop();
  }

  registerAgent(slot: number, action: KeyAction<{}>): void {
    this.resetDisplayState(action);
    this.agents.set(action.id, { action, slot });
    this.requestRender();
  }

  unregisterAgent(action: ActionIdentity): void {
    const button = this.agentButtons.get(action.id);
    if (button) for (const press of button.active) press.abort.abort();
    this.agentButtons.delete(action.id);
    this.unregister(action, this.agents);
  }

  setAgentDisplaySettings(settings: AgentDisplaySettings): void {
    const showContextRings = settings.showContextRings !== false;
    const activeQueueEnabled = settings.activeQueueEnabled === true;
    const taskSource = parseTaskSources(settings, this.platform);
    const contextRingsChanged = this.showContextRings !== showContextRings;
    const activeQueueChanged = this.activeQueueEnabled !== activeQueueEnabled;
    const taskSourceChanged = !taskSourcesEqual(this.taskSource, taskSource);
    if (!contextRingsChanged && !activeQueueChanged && !taskSourceChanged) return;
    this.showContextRings = showContextRings;
    this.activeQueueEnabled = activeQueueEnabled;
    this.taskSource = taskSource;
    if (activeQueueChanged || taskSourceChanged) {
      this.activeQueueRankIndex.clear();
      if (taskSourceChanged) {
        void this.syncTaskSourceDemand().catch(() => streamDeck.logger.error("Agent display settings refresh failed."));
        void this.t3Code.refresh().catch(() => streamDeck.logger.error("T3 refresh failed."));
      }
      void this.refreshDisplay().catch(() => streamDeck.logger.error("Agent display settings refresh failed."));
    } else {
      this.requestRender();
    }
  }

  registerMicroAction(slot: MicroActionSlot, action: KeyAction<{}>): void {
    this.resetDisplayState(action);
    this.microActions.set(action.id, { action, slot });
    this.requestRender();
  }

  unregisterMicroAction(action: ActionIdentity): void {
    this.unregister(action, this.microActions);
  }

  registerFixedAction(action: KeyAction<{}>, source: FixedIconSource): void {
    this.resetDisplayState(action);
    this.fixedActions.set(action.id, { action, source });
    this.requestRender();
  }

  unregisterFixedAction(action: ActionIdentity): void {
    this.unregister(action, this.fixedActions);
  }

  registerHostToggle(action: KeyAction<{}>): void {
    this.resetDisplayState(action);
    this.hostToggleActions.set(action.id, action);
    this.requestRender();
  }

  unregisterHostToggle(action: ActionIdentity): void {
    this.unregister(action, this.hostToggleActions);
  }

  registerUsageLimit(action: KeyAction<{}>, settings: UsageKeySettings): void {
    this.resetDisplayState(action);
    this.usageLimitActions.set(action.id, { action, settings });
    this.refreshT3Usage();
    this.renderUsageAction("Usage limit", action);
  }

  updateUsageLimitSettings(action: KeyAction<{}>, settings: UsageKeySettings): void {
    if (this.usageLimitActions.get(action.id)?.action !== action) this.resetDisplayState(action);
    this.usageLimitActions.set(action.id, { action, settings });
    this.refreshT3Usage();
    this.renderUsageAction("Usage limit", action);
  }

  unregisterUsageLimit(action: ActionIdentity): void {
    this.unregister(action, this.usageLimitActions);
  }

  registerUsageOverview(action: KeyAction<{}>, settings: UsageKeySettings): void {
    this.resetDisplayState(action);
    this.usageOverviewActions.set(action.id, { action, settings });
    this.refreshT3Usage();
    this.renderUsageAction("Usage overview", action);
  }

  updateUsageOverviewSettings(action: KeyAction<{}>, settings: UsageKeySettings): void {
    if (this.usageOverviewActions.get(action.id)?.action !== action) this.resetDisplayState(action);
    this.usageOverviewActions.set(action.id, { action, settings });
    this.refreshT3Usage();
    this.renderUsageAction("Usage overview", action);
  }

  unregisterUsageOverview(action: ActionIdentity): void {
    this.unregister(action, this.usageOverviewActions);
  }

  registerRateLimitReset(action: KeyAction<{}>): void {
    this.resetDisplayState(action);
    this.rateLimitResetActions.set(action.id, action);
    this.renderUsageAction("Rate-limit reset", action);
  }

  unregisterRateLimitReset(action: ActionIdentity): void {
    this.unregister(action, this.rateLimitResetActions);
  }

  async toggleTargetHost(): Promise<void> {
    await this.renderAll();
  }

  sendAgent(slot: number, act: 0 | 1, action: ActionIdentity): Promise<void> {
    if (act === 0) {
      const button = this.agentButtons.get(action.id);
      const press = button?.press;
      if (!button || !press) return Promise.resolve();
      button.press = undefined;
      return this.enqueueAgent(action.id, button, async () => {
        try {
          try {
            await press.down;
          } catch {
            /* The native owner may already have delivered the press. */
          }
          if (
            press.abort.signal.aborted ||
            !press.assignment ||
            (press.assignment.taskSource && press.assignment.taskSource !== "codex")
          )
            return;
          await this.codex.microBridge.sendAgent(
            press.assignment.sourceSlot,
            0,
            press.assignment.threadKey!,
            press.abort.signal,
          );
          void this.refresh();
        } finally {
          button.active.delete(press);
        }
      });
    }
    const existing = this.agentButtons.get(action.id);
    if (existing?.press && !existing.press.failed) return existing.press.down;
    const button = existing ?? { active: new Set<AgentPress>() };
    this.agentButtons.set(action.id, button);
    if (button.press) button.active.delete(button.press);
    const state = this.displayStates.get(action.id);
    const route = state && state.generation === this.displayGeneration ? state.route : undefined;
    const displayed = route !== undefined ? (route ?? undefined) : this.routedSlots[slot];
    const assignment = displayed && this.isAssignmentSourceEnabled(displayed) ? displayed : undefined;
    const emptyAllowed = this.effectiveActiveQueueEnabled();
    const abort = new AbortController();
    const press: AgentPress = { assignment, down: Promise.resolve(), abort, failed: false };
    const down = this.enqueueAgent(action.id, button, async () => {
      if (abort.signal.aborted) return;
      const current = press.assignment;
      if (!current) {
        if (emptyAllowed) return;
        throw new Error(`No Codex task is assigned to global agent slot ${slot + 1}.`);
      }
      if (!this.isAssignmentSourceEnabled(current)) {
        press.assignment = undefined;
        if (emptyAllowed) return;
        throw new Error(`No Codex task is assigned to global agent slot ${slot + 1}.`);
      }
      if (current.taskSource === "t3code") {
        if (await this.t3Code.open(current, abort.signal)) await this.refreshDisplay();
        return;
      }
      if (current.taskSource === "opencode") {
        if (await this.openCode.open(current, abort.signal)) await this.refreshDisplay();
        return;
      }
      if (!current.threadKey) throw new Error("The selected Codex task has no stable thread identity.");
      await this.codex.microBridge.sendAgent(current.sourceSlot, 1, current.threadKey, abort.signal);
    });
    press.down = down;
    void down.catch(() => {
      press.failed = true;
    });
    button.press = press;
    button.active.add(press);
    return down;
  }

  private enqueueAgent(id: string, button: AgentButton, operation: () => Promise<void>): Promise<void> {
    const previous = button.tail;
    const pending = previous ? previous.catch(() => undefined).then(operation) : operation();
    button.tail = pending;
    void pending
      .finally(() => {
        if (button.tail !== pending) return;
        button.tail = undefined;
        if (button.active.size === 0 && this.agentButtons.get(id) === button) this.agentButtons.delete(id);
      })
      .catch(() => undefined);
    return pending;
  }

  async sendMicroAction(slot: MicroActionSlot, act: 0 | 1): Promise<void> {
    await this.codex.microBridge.sendAction(slot, act);
  }

  async sendJoystick(direction: MicroDirection, distance: 0 | 1): Promise<void> {
    await this.codex.microBridge.sendJoystick(direction, distance);
  }

  async sendEncoder(act: 0 | 1): Promise<void> {
    await this.codex.microBridge.sendEncoder(act);
  }

  async adjustReasoning(direction: ReasoningAdjustment): Promise<void> {
    await this.codex.microBridge.adjustReasoning(direction);
  }

  async runKeycap(keycapId: OfficialKeycapId): Promise<void> {
    await this.codex.microBridge.runKeycap(keycapId);
  }

  async createTask(): Promise<void> {
    await openCodexThread("new");
  }

  private startCodex(generation: number): Promise<void> {
    if (this.codexStartInFlight) return this.codexStartInFlight;
    const pending = (async () => {
      try {
        await this.codex.start();
      } catch (error) {
        if (this.isCurrentGeneration(generation)) this.codexStartRetryAt = Date.now() + 30_000;
        throw error;
      }
      if (!this.isCurrentGeneration(generation)) return;
      this.codexStarted = true;
      this.codexStartRetryAt = 0;
      void this.syncTaskSourceDemand().catch((error) =>
        streamDeck.logger.error(`Source preparation failed: ${String(error)}`),
      );
      void this.refresh();
      void this.refreshDisplay().catch((error) =>
        streamDeck.logger.error(`Display projection failed: ${String(error)}`),
      );
    })();
    this.codexStartInFlight = pending;
    void pending
      .finally(() => {
        if (this.codexStartInFlight === pending) this.codexStartInFlight = undefined;
      })
      .catch(() => undefined);
    return pending;
  }

  private refresh(): Promise<void> {
    if (this.stopped || !this.codexStarted) return Promise.resolve();
    if (this.refreshInFlight) return this.refreshInFlight;
    const generation = this.displayGeneration;
    const pending = this.codex
      .refresh()
      .then(() => {
        if (this.isCurrentGeneration(generation)) this.requestProjection();
      })
      .catch((error) => {
        if (this.isCurrentGeneration(generation)) streamDeck.logger.error(`Codex refresh failed: ${String(error)}`);
      });
    this.refreshInFlight = pending;
    void pending.finally(() => {
      if (this.refreshInFlight === pending) this.refreshInFlight = undefined;
    });
    return pending;
  }

  private refreshOwners(): void {
    if (this.stopped) return;
    const startGeneration = this.displayGeneration;
    if (
      !this.codexStarted &&
      !this.codexStartInFlight &&
      this.isCurrentGeneration(startGeneration) &&
      Date.now() >= this.codexStartRetryAt
    ) {
      void this.startCodex(startGeneration).catch((error) => {
        if (this.isCurrentGeneration(startGeneration))
          streamDeck.logger.error(`Codex initialization failed: ${String(error)}`);
      });
    }
    void this.refresh();
    void this.t3Code.refresh().catch((error) => streamDeck.logger.error(`T3 refresh failed: ${String(error)}`));
    void this.syncOpenCodeDemand().catch((error) =>
      streamDeck.logger.error(`OpenCode preparation failed: ${String(error)}`),
    );
    this.refreshT3Usage();
    if (process.platform !== "darwin" || this.quotaInFlight) return;
    const generation = this.displayGeneration;
    const pending = readCodexBarUsage()
      .then((usage) => {
        if (!this.isCurrentGeneration(generation)) return;
        this.codexBarUsage = usage;
        this.requestProjection();
      })
      .catch((error) => {
        if (this.isCurrentGeneration(generation)) streamDeck.logger.error(`Quota refresh failed: ${String(error)}`);
      });
    this.quotaInFlight = pending;
    void pending.finally(() => {
      if (this.quotaInFlight === pending) this.quotaInFlight = undefined;
    });
  }

  private requestProjection(): void {
    if (this.stopped || this.projectionQueued) return;
    this.projectionQueued = true;
    setImmediate(() => {
      this.projectionQueued = false;
      if (!this.stopped)
        void this.refreshDisplay().catch((error) =>
          streamDeck.logger.error(`Display projection failed: ${String(error)}`),
        );
    });
  }

  private syncTaskSourceDemand(): Promise<void> {
    this.t3Code.syncDemand(this.taskSource, this.codex.localHost, this.stopped);
    return this.syncOpenCodeDemand();
  }

  private syncOpenCodeDemand(): Promise<void> {
    return this.openCode.syncDemand(this.taskSource, this.codex.localHost, this.stopped);
  }

  private refreshT3Usage(): void {
    if (this.stopped || !this.t3Usage || this.t3UsageInFlight) return;
    if (!this.hasT3UsageDemand()) return;
    const now = Date.now();
    if (now - this.lastT3UsagePoll < 60_000) return;
    this.lastT3UsagePoll = now;
    const generation = this.displayGeneration;
    const pending = this.t3Usage
      .refresh()
      .then(() => {
        if (this.isCurrentGeneration(generation)) this.requestProjection();
      })
      .catch((error) => {
        if (this.isCurrentGeneration(generation)) streamDeck.logger.error(`T3 usage refresh failed: ${String(error)}`);
      });
    this.t3UsageInFlight = pending;
    void pending.finally(() => {
      if (this.t3UsageInFlight === pending) this.t3UsageInFlight = undefined;
    });
  }

  private hasT3UsageDemand(): boolean {
    const usesT3 = (settings: UsageKeySettings): boolean => isT3UsageSource(settings.source);
    for (const registration of this.usageLimitActions.values()) if (usesT3(registration.settings)) return true;
    for (const registration of this.usageOverviewActions.values()) if (usesT3(registration.settings)) return true;
    return false;
  }

  private async refreshDisplay(): Promise<void> {
    this.openCode.refreshOpenCodeSnapshot();
    const inputs = this.codex.localSnapshot ? [this.codex.localSnapshot] : [];
    const healthSignature = `${this.codex.localHealth.state}:${this.codex.localHealth.reason ?? ""}`;
    if (healthSignature !== this.lastHostHealthSignature) {
      this.lastHostHealthSignature = healthSignature;
      streamDeck.logger.info(`Local Codex health: ${healthSignature}`);
    }
    const now = Date.now();
    const activeQueueEnabled = this.effectiveActiveQueueEnabled();
    const queueInputs = activeQueueEnabled && this.codex.localHealth.reason === "codex-not-running" ? [] : inputs;
    const codexSlots = activeQueueEnabled
      ? this.activityIndex.mergeActiveCatalog(queueInputs[0], now)
      : this.activityIndex.merge(this.codex.localSnapshot, now);
    const merged = selectTaskCandidates(this.taskSource, codexSlots, this.openCode.openCodeSlots, this.t3Code.slots);
    this.routedSlots = activeQueueEnabled
      ? projectActiveQueue(merged, queueInputs, this.activeQueueRankIndex, now)
      : merged;

    const assignments = this.routedSlots
      .map((slot) => `${slot.id}=${slot.taskSource ?? "codex"}:${slot.host.platform}`)
      .join(" ");
    if (assignments !== this.lastAssignmentSignature) {
      this.lastAssignmentSignature = assignments;
      streamDeck.logger.info(`Agent slots: ${assignments || "empty"}`);
    }

    const statuses = this.routedSlots
      .map((slot) => `${slot.taskSource ?? "codex"}:${slot.host.hostId}:${slot.status}:${slot.selected}`)
      .join(",");
    if (statuses !== this.lastStatusSignature) {
      this.lastStatusSignature = statuses;
      streamDeck.logger.info(
        `Agent states: ${this.routedSlots.map((slot) => `${slot.id + 1}=${slot.status}`).join(" ") || "empty"}`,
      );
    }

    const target = this.targetSnapshot();
    const layout = JSON.stringify({ theme: target?.theme, slots: target?.layout.slots });
    if (layout !== this.lastLayoutSignature) {
      this.lastLayoutSignature = layout;
      this.keycapImages.clear();
      if (target)
        streamDeck.logger.info(`Codex Micro layout synchronized (${target.agentSource}, ${target.theme} theme).`);
    }
    await this.renderAll();
  }

  private requestRender(): void {
    void this.renderAll().catch((error) => streamDeck.logger.error(`Display render failed: ${String(error)}`));
  }

  private renderAll(animatedOnly = false): Promise<void> {
    this.desiredDisplayRevision++;
    if (!animatedOnly) this.displayNeedsAll = true;
    // Input waits for the pass containing its revision, never for an endless animation drain.
    if (!this.nextDisplayPass) {
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      this.nextDisplayPass = { promise, resolve, reject };
    }
    const requested = this.nextDisplayPass.promise;
    if (this.displayInFlight) return requested;
    const pending = Promise.resolve().then(async () => {
      while (!this.stopped && this.attemptedDisplayRevision !== this.desiredDisplayRevision) {
        const pass = this.nextDisplayPass;
        this.nextDisplayPass = undefined;
        this.attemptedDisplayRevision = this.desiredDisplayRevision;
        const animatedOnly = !this.displayNeedsAll;
        this.displayNeedsAll = false;
        try {
          await this.renderOnce(animatedOnly);
          pass?.resolve();
        } catch (error) {
          pass?.reject(error);
        }
      }
      this.nextDisplayPass?.resolve();
      this.nextDisplayPass = undefined;
    });
    this.displayInFlight = pending;
    void pending
      .finally(() => {
        if (this.displayInFlight !== pending) return;
        this.displayInFlight = undefined;
        if (!this.stopped && this.attemptedDisplayRevision !== this.desiredDisplayRevision) this.requestRender();
      })
      .catch(() => undefined);
    return requested;
  }

  private async renderOnce(animatedOnly: boolean): Promise<void> {
    const generation = this.displayGeneration;
    const registeredRender = (action: KeyAction<{}>, draw: () => Promise<void>) => {
      const state = this.displayState(action);
      return async () => {
        if (state && this.isCurrentDisplay(state)) await draw();
      };
    };
    const agents = [...this.agents.values()].filter(({ slot }) => !animatedOnly || this.isAnimatedAgent(slot));
    const renders = agents.map((registration) =>
      registeredRender(registration.action, () => this.renderAgent(registration)),
    );
    if (!animatedOnly)
      renders.push(
        ...[...this.microActions.values()].map((registration) =>
          registeredRender(registration.action, () => this.renderMicroAction(registration)),
        ),
        ...[...this.fixedActions.values()].map((registration) =>
          registeredRender(registration.action, () => this.renderFixedAction(registration)),
        ),
        ...[...this.hostToggleActions.values()].map((action) =>
          registeredRender(action, () => this.renderHostToggle(action)),
        ),
        ...[...this.usageLimitActions.values()].map((registration) =>
          registeredRender(registration.action, () => this.renderUsageLimit(registration)),
        ),
        ...[...this.usageOverviewActions.values()].map((registration) =>
          registeredRender(registration.action, () => this.renderUsageOverview(registration)),
        ),
        ...[...this.rateLimitResetActions.values()].map((action) =>
          registeredRender(action, () => this.renderRateLimitReset(action)),
        ),
      );
    let failure: unknown;
    for (const render of renders) {
      if (this.stopped || generation !== this.displayGeneration) return;
      try {
        await render();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }

  private async renderAgent({ action, slot }: AgentRegistration): Promise<void> {
    const agent = this.routedSlots[slot];
    const route = agent ?? null;
    const health = this.agentHealth(agent);
    const codexStopped = slot < 4 && health.state === "degraded" && health.reason === "codex-not-running";
    const healthyQueueGap = this.effectiveActiveQueueEnabled() && !agent && health.state === "ready";
    if (codexStopped || healthyQueueGap) {
      await this.setImage(action, renderAgentBlackKey(), undefined, null);
      return;
    }
    const unavailableTitle =
      health.state === "degraded"
        ? "Signals uncertain"
        : health.state === "offline"
          ? "Host offline"
          : health.state === "connecting"
            ? "Connecting"
            : "Not assigned";
    const title = agent?.title ?? (agent?.threadKey && health.state === "ready" ? "New chat" : unavailableTitle);
    const status = agent ? visualStatusFromMicro(agent.status) : "empty";
    const theme = this.targetSnapshot()?.theme ?? this.codex.localSnapshot?.snapshot.theme ?? "light";
    const hostBadge = agent?.taskSource === "t3code" ? "T3" : agent?.taskSource === "opencode" ? "O" : undefined;
    await this.setImage(
      action,
      renderAgentKey(
        slot,
        title,
        status,
        agent?.selected ?? false,
        this.animationFrame,
        theme,
        hostBadge,
        health.state,
        agent?.contextUsedPercent,
        this.showContextRings && (!agent?.taskSource || agent.taskSource === "codex"),
      ),
      undefined,
      route,
    );
  }

  private isAnimatedAgent(slot: number): boolean {
    const agent = this.routedSlots[slot];
    if (!agent) return false;
    const status = visualStatusFromMicro(agent.status);
    return status === "thinking" || status === "input";
  }

  private async renderAnimatedAgents(): Promise<void> {
    if ([...this.agents.values()].some(({ slot }) => this.isAnimatedAgent(slot))) await this.renderAll(true);
  }

  private async renderMicroAction({ action, slot }: MicroActionRegistration): Promise<void> {
    const state = this.displayState(action);
    const snapshot = this.targetSnapshot();
    if (!snapshot) return;
    const keycapId = snapshot.layout.slots[slot]?.keycapId;
    if (!keycapId) {
      await this.setImage(action, renderFallbackKeycap("", snapshot.theme), state);
      return;
    }
    const image = await this.keycapImage(keycapId, snapshot.theme);
    if (image) await this.setImage(action, image, state);
  }

  private async renderFixedAction(registration: FixedIconRegistration): Promise<void> {
    const state = this.displayState(registration.action);
    const theme = this.targetSnapshot()?.theme ?? "dark";
    const image =
      registration.source.kind === "builtin"
        ? renderBuiltinKeycap(registration.source.name, theme)
        : await this.keycapImage(registration.source.keycapId, theme);
    if (image) await this.setImage(registration.action, image, state);
  }

  private async renderHostToggle(action: KeyAction<{}>): Promise<void> {
    const label = (this.codex.localHost?.platform ?? process.platform) === "darwin" ? "MAC" : "WIN";
    const theme = this.targetSnapshot()?.theme ?? "dark";
    await this.setImage(action, renderHostTargetKey(label, this.targetHealth().state, theme));
  }

  private async renderUsageLimit({ action, settings }: UsageLimitRegistration): Promise<void> {
    const source = this.accountUsageSource(settings.source);
    const usage = source.usage;
    const window = selectUsageWindow(usage, settings.mode);
    const requestedKind: UsageWindowKind = settings.mode === "auto" ? (window?.kind ?? "other") : settings.mode;
    await this.setImage(
      action,
      renderUsageLimitKey(
        window,
        requestedKind,
        usageTheme(source),
        source.health.state,
        settings.source,
        settings.showRemaining,
      ),
    );
  }

  private async renderUsageOverview({ action, settings }: UsageOverviewRegistration): Promise<void> {
    const source = this.accountUsageSource(settings.source);
    const usage = source.usage;
    const topWindow = selectUsageBarWindow(usage, settings.topWindow);
    const bottomWindow = selectUsageBarWindow(usage, settings.bottomWindow);
    await this.setImage(
      action,
      renderUsageOverviewKey(
        topWindow,
        usageLabel(settings.topWindow),
        bottomWindow,
        usageLabel(settings.bottomWindow),
        usageTheme(source),
        source.health.state,
        settings.source,
        settings.showRemaining,
        settings.overviewLayout,
      ),
    );
  }

  private async renderRateLimitReset(action: KeyAction<{}>): Promise<void> {
    const source = this.accountUsageSource("codex-auto");
    const usage = source.usage;
    await this.setImage(
      action,
      renderRateLimitResetKey(usage?.resetCreditsAvailable ?? null, usageTheme(source), source.health.state),
    );
  }

  private targetHealth(): HostHealth {
    return this.codex.localHealth;
  }

  private agentHealth(agent: RoutedAgentSlot | undefined): HostHealth {
    if (!agent) return this.selectedTaskHealth();
    if (agent.taskSource === "t3code") return this.t3Code.health;
    if (agent.taskSource === "opencode") return this.openCode.openCodeHealth;
    return this.codex.localHealth;
  }

  private selectedTaskHealth(): HostHealth {
    const selected: HostHealth[] = [
      ...(this.taskSource.has("Codex") ? [this.targetHealth()] : []),
      ...(this.taskSource.has("OpenCode") ? [this.openCode.openCodeHealth] : []),
      ...(this.taskSource.has("T3 Code") ? [this.t3Code.health] : []),
    ];
    if (selected.length === 1) return selected[0]!;
    if (selected.length === 0) return this.targetHealth();
    return (
      selected.find((item) => item.state === "ready") ??
      selected.find((item) => item.state === "degraded") ??
      selected[0]!
    );
  }

  private targetSnapshot(): MicroSnapshot | undefined {
    return this.codex.localSnapshot?.snapshot;
  }

  private accountUsageSource(source: UsageSource): AccountUsageSource {
    if (isT3UsageSource(source)) {
      const health = this.t3Usage?.health ?? { state: "offline", changedAt: Date.now() };
      return {
        health:
          this.t3Usage?.stale?.[source] === true
            ? { state: "degraded", reason: "snapshot-stale", changedAt: health.changedAt }
            : health,
        hostId: this.codex.localHost?.hostId,
        usage: this.t3Usage?.snapshots[source],
        theme: this.codex.localSnapshot?.snapshot.theme,
      };
    }
    return selectAccountUsage(
      this.codex.localHost,
      this.codex.localSnapshot,
      this.codex.localHealth,
      this.codexBarUsage,
      source,
    );
  }

  private displayState(action: KeyAction<{}>): DisplayState | undefined {
    if (this.stopped) return undefined;
    let state = this.displayStates.get(action.id);
    if (!state) {
      const registeredAction =
        this.agents.get(action.id)?.action ??
        this.microActions.get(action.id)?.action ??
        this.fixedActions.get(action.id)?.action ??
        this.hostToggleActions.get(action.id) ??
        this.usageLimitActions.get(action.id)?.action ??
        this.usageOverviewActions.get(action.id)?.action ??
        this.rateLimitResetActions.get(action.id);
      if (registeredAction !== action) return undefined;
      state = { action, generation: this.displayGeneration, revision: 0, cleared: false };
      this.displayStates.set(action.id, state);
    }
    return state.action === action ? state : undefined;
  }

  private isCurrentDisplay(state: DisplayState): boolean {
    return (
      !this.stopped && state.generation === this.displayGeneration && this.displayStates.get(state.action.id) === state
    );
  }

  private async setImage(
    action: KeyAction<{}>,
    image: string,
    state = this.displayState(action),
    route?: RoutedAgentSlot | null,
  ): Promise<void> {
    if (!state || !this.isCurrentDisplay(state)) return;
    if (!state.cleared) {
      const revision = state.revision;
      await action.setTitle("");
      if (!this.isCurrentDisplay(state)) return;
      if (state.revision === revision) state.cleared = true;
    }
    if (!this.isCurrentDisplay(state)) return;
    if (state.image !== image) {
      await action.setImage(image);
      if (!this.isCurrentDisplay(state)) return;
      state.image = image;
    }
    if (route !== undefined) state.route = route;
  }

  private resetDisplayState(action: KeyAction<{}>): void {
    this.displayStates.set(action.id, { action, generation: this.displayGeneration, revision: 0, cleared: false });
  }

  private effectiveActiveQueueEnabled(): boolean {
    return usesActiveQueue(this.taskSource, this.activeQueueEnabled);
  }

  private isAssignmentSourceEnabled(assignment: RoutedAgentSlot): boolean {
    if (assignment.taskSource === "opencode") return this.taskSource.has("OpenCode");
    if (assignment.taskSource === "t3code") return this.taskSource.has("T3 Code");
    return this.taskSource.has("Codex");
  }

  private renderUsageAction(label: string, action: KeyAction<{}>): void {
    void this.renderAll()
      .then(() => streamDeck.logger.info(`${label} action rendered (${action.id}).`))
      .catch((error) => streamDeck.logger.error(`${label} action render failed (${action.id}): ${String(error)}`));
  }

  private unregister<T>(action: ActionIdentity, registrations: Map<string, T>): void {
    registrations.delete(action.id);
    this.displayStates.delete(action.id);
  }

  private scheduleRefresh(generation: number): void {
    if (!this.isCurrentGeneration(generation)) return;
    this.poll = setTimeout(() => {
      if (!this.isCurrentGeneration(generation)) return;
      this.refreshOwners();
      this.scheduleRefresh(generation);
    }, 1_200);
  }

  private scheduleAnimation(generation: number): void {
    if (!this.isCurrentGeneration(generation)) return;
    this.animation = setTimeout(() => {
      if (!this.isCurrentGeneration(generation)) return;
      this.animationFrame = (this.animationFrame + 2) % 12;
      void this.renderAnimatedAgents().catch((error) =>
        streamDeck.logger.error(`Animation render failed: ${String(error)}`),
      );
      this.scheduleAnimation(generation);
    }, 500);
  }

  private keycapImage(keycapId: string, theme: "light" | "dark"): Promise<string | null> {
    const cacheKey = `${theme}:${keycapId}`;
    let pending = this.keycapImages.get(cacheKey);
    if (pending) return pending;
    pending = readLocalKeycapSvg(keycapId)
      .then((svg) => {
        if (svg === null) throw new Error("Local keycap unavailable.");
        return renderImportedKeycap(svg, theme);
      })
      .catch(() => renderFallbackKeycap(keycapId, theme));
    this.keycapImages.set(cacheKey, pending);
    return pending;
  }
}
