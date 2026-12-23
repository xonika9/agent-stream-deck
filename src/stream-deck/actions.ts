import streamDeck, {
  action,
  type DidReceiveSettingsEvent,
  type KeyDownEvent,
  type KeyUpEvent,
  type WillAppearEvent,
  type WillDisappearEvent,
  SingletonAction,
} from "@elgato/streamdeck";
import type { DeckController, FixedIconSource } from "./controller.js";
import type { OfficialKeycapId } from "#codex";
import type { MicroActionSlot, MicroDirection, ReasoningAdjustment } from "#agents";
import { parseUsageSettings } from "#usage";

async function reportActionFailure(
  action: { showAlert(): Promise<void> },
  message: string,
  error: unknown,
): Promise<void> {
  streamDeck.logger.error(`${message}: ${String(error)}`);
  try {
    await action.showAlert();
  } catch {
    streamDeck.logger.error(`${message}: alert delivery failed`);
  }
}

async function runReported(
  action: { showAlert(): Promise<void> },
  message: string,
  operation: () => Promise<void>,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    await reportActionFailure(action, message, error);
  }
}

/** Sends one release for each held key, whether the key is let go or its page disappears first. */
class HeldInput {
  private readonly held = new Map<string, KeyDownEvent["action"]>();

  constructor(
    private readonly failureMessage: string,
    private readonly send: (act: 0 | 1) => Promise<void>,
  ) {}

  press(action: KeyDownEvent["action"]): Promise<void> {
    this.held.set(action.id, action);
    return runReported(action, this.failureMessage, () => this.send(1));
  }

  release(id: string): Promise<void> {
    const action = this.held.get(id);
    if (!action) return Promise.resolve();
    this.held.delete(id);
    return runReported(action, this.failureMessage, () => this.send(0));
  }
}

abstract class FixedKeyAction extends SingletonAction {
  constructor(
    protected readonly controller: DeckController,
    private readonly icon: FixedIconSource,
  ) {
    super();
  }

  override onWillAppear(ev: WillAppearEvent): void {
    if (ev.action.isKey()) this.controller.registerFixedAction(ev.action, this.icon);
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.controller.unregisterFixedAction(ev.action);
  }
}

abstract class AgentAction extends SingletonAction {
  constructor(
    private readonly controller: DeckController,
    private readonly slot: number,
  ) {
    super();
  }

  override onWillAppear(ev: WillAppearEvent): void {
    if (ev.action.isKey()) this.controller.registerAgent(this.slot, ev.action);
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.controller.unregisterAgent(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): Promise<void> {
    return runReported(ev.action, `Agent key ${this.slot + 1} failed`, () =>
      this.controller.sendAgent(this.slot, 1, ev.action),
    );
  }

  override onKeyUp(ev: KeyUpEvent): Promise<void> {
    return runReported(ev.action, `Agent key ${this.slot + 1} failed`, () =>
      this.controller.sendAgent(this.slot, 0, ev.action),
    );
  }
}

@action({ UUID: "com.xonika9.codex-deck.agent-1" })
export class Agent1 extends AgentAction {
  constructor(c: DeckController) {
    super(c, 0);
  }
}
@action({ UUID: "com.xonika9.codex-deck.agent-2" })
export class Agent2 extends AgentAction {
  constructor(c: DeckController) {
    super(c, 1);
  }
}
@action({ UUID: "com.xonika9.codex-deck.agent-3" })
export class Agent3 extends AgentAction {
  constructor(c: DeckController) {
    super(c, 2);
  }
}
@action({ UUID: "com.xonika9.codex-deck.agent-4" })
export class Agent4 extends AgentAction {
  constructor(c: DeckController) {
    super(c, 3);
  }
}
@action({ UUID: "com.xonika9.codex-deck.agent-5" })
export class Agent5 extends AgentAction {
  constructor(c: DeckController) {
    super(c, 4);
  }
}
@action({ UUID: "com.xonika9.codex-deck.agent-6" })
export class Agent6 extends AgentAction {
  constructor(c: DeckController) {
    super(c, 5);
  }
}

abstract class MicroKeyAction extends SingletonAction {
  private readonly input: HeldInput;

  constructor(
    private readonly controller: DeckController,
    private readonly slot: MicroActionSlot,
  ) {
    super();
    this.input = new HeldInput(`Micro action ${slot} failed`, (act) => controller.sendMicroAction(slot, act));
  }

  override onWillAppear(ev: WillAppearEvent): void {
    if (ev.action.isKey()) this.controller.registerMicroAction(this.slot, ev.action);
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    void this.input.release(ev.action.id);
    this.controller.unregisterMicroAction(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): Promise<void> {
    return this.input.press(ev.action);
  }

  override onKeyUp(ev: KeyUpEvent): Promise<void> {
    return this.input.release(ev.action.id);
  }
}

abstract class HeldFixedKeyAction extends FixedKeyAction {
  constructor(
    controller: DeckController,
    icon: FixedIconSource,
    private readonly input: HeldInput,
  ) {
    super(controller, icon);
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    void this.input.release(ev.action.id);
    super.onWillDisappear(ev);
  }

  override onKeyDown(ev: KeyDownEvent): Promise<void> {
    return this.input.press(ev.action);
  }

  override onKeyUp(ev: KeyUpEvent): Promise<void> {
    return this.input.release(ev.action.id);
  }
}

abstract class JoystickAction extends HeldFixedKeyAction {
  constructor(controller: DeckController, direction: MicroDirection, icon: FixedIconSource) {
    super(
      controller,
      icon,
      new HeldInput(`Joystick ${direction} failed`, (distance) => controller.sendJoystick(direction, distance)),
    );
  }
}

class EncoderAction extends HeldFixedKeyAction {
  constructor(controller: DeckController) {
    super(
      controller,
      { kind: "local", keycapId: "MIND-" },
      new HeldInput("Reasoning encoder failed", (act) => controller.sendEncoder(act)),
    );
  }
}

/** `cancelled` marks a vanished key or a stopped controller; an ordinary release still reports its failure. */
type ReasoningAttempt = { cancelled: boolean };
type ReasoningHold = ReasoningAttempt & { timer?: NodeJS.Timeout };

abstract class ReasoningAdjustmentAction extends FixedKeyAction {
  private readonly holds = new Map<string, ReasoningHold>();
  /** Adjustments still awaiting Codex; they outlive the hold when the key is released first. */
  private readonly pending = new Map<string, Set<ReasoningAttempt>>();

  constructor(
    controller: DeckController,
    private readonly direction: ReasoningAdjustment,
  ) {
    super(controller, { kind: "local", keycapId: direction === "increase" ? "MIND+" : "MIND-" });
    controller.onStop(() => this.stopAll());
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    if (this.holds.has(ev.action.id)) return;
    const hold: ReasoningHold = { cancelled: false };
    this.holds.set(ev.action.id, hold);
    await this.repeat(ev, hold, 500);
  }

  override onKeyUp(ev: KeyUpEvent): void {
    this.stop(ev.action.id);
  }
  override onWillDisappear(ev: WillDisappearEvent): void {
    const hold = this.holds.get(ev.action.id);
    if (hold) hold.cancelled = true;
    for (const attempt of this.pending.get(ev.action.id) ?? []) attempt.cancelled = true;
    this.stop(ev.action.id);
    super.onWillDisappear(ev);
  }

  private async repeat(ev: KeyDownEvent, hold: ReasoningHold, delay: number): Promise<void> {
    if (this.holds.get(ev.action.id) !== hold) return;
    const attempt = this.trackAttempt(ev.action.id);
    try {
      await this.controller.adjustReasoning(this.direction);
    } catch (error) {
      if (hold.cancelled || attempt.cancelled) return;
      if (this.holds.get(ev.action.id) === hold) this.stop(ev.action.id);
      await reportActionFailure(ev.action, `Reasoning ${this.direction} failed`, error);
      return;
    } finally {
      this.forgetAttempt(ev.action.id, attempt);
    }
    if (this.holds.get(ev.action.id) === hold) {
      hold.timer = setTimeout(() => void this.repeat(ev, hold, 300), delay);
    }
  }

  private trackAttempt(id: string): ReasoningAttempt {
    const attempt: ReasoningAttempt = { cancelled: false };
    const attempts = this.pending.get(id) ?? new Set<ReasoningAttempt>();
    attempts.add(attempt);
    this.pending.set(id, attempts);
    return attempt;
  }

  private forgetAttempt(id: string, attempt: ReasoningAttempt): void {
    const attempts = this.pending.get(id);
    attempts?.delete(attempt);
    if (attempts?.size === 0) this.pending.delete(id);
  }

  private stop(id: string): void {
    const hold = this.holds.get(id);
    if (hold?.timer) clearTimeout(hold.timer);
    this.holds.delete(id);
  }

  private stopAll(): void {
    for (const hold of this.holds.values()) {
      hold.cancelled = true;
      if (hold.timer) clearTimeout(hold.timer);
    }
    this.holds.clear();
    for (const attempts of this.pending.values()) for (const attempt of attempts) attempt.cancelled = true;
  }
}

abstract class DirectKeycapAction extends FixedKeyAction {
  constructor(
    controller: DeckController,
    private readonly keycapId: OfficialKeycapId,
  ) {
    super(controller, { kind: "local", keycapId });
  }

  override onKeyDown(ev: KeyDownEvent): Promise<void> {
    return runReported(ev.action, `Keycap ${this.keycapId} failed`, () => this.controller.runKeycap(this.keycapId));
  }
}

@action({ UUID: "com.xonika9.codex-deck.fast" })
export class Fast extends MicroKeyAction {
  constructor(c: DeckController) {
    super(c, "ACT06");
  }
}
@action({ UUID: "com.xonika9.codex-deck.approve" })
export class Approve extends MicroKeyAction {
  constructor(c: DeckController) {
    super(c, "ACT07");
  }
}
@action({ UUID: "com.xonika9.codex-deck.decline" })
export class Decline extends MicroKeyAction {
  constructor(c: DeckController) {
    super(c, "ACT08");
  }
}
@action({ UUID: "com.xonika9.codex-deck.fork" })
export class Fork extends MicroKeyAction {
  constructor(c: DeckController) {
    super(c, "ACT09");
  }
}
@action({ UUID: "com.xonika9.codex-deck.dictation" })
export class Dictation extends MicroKeyAction {
  constructor(c: DeckController) {
    super(c, "ACT10_ACT11");
  }
}
@action({ UUID: "com.xonika9.codex-deck.send" })
export class Send extends MicroKeyAction {
  constructor(c: DeckController) {
    super(c, "ACT12");
  }
}
@action({ UUID: "com.xonika9.codex-deck.plan" })
export class Plan extends JoystickAction {
  constructor(c: DeckController) {
    super(c, "up", { kind: "local", keycapId: "BRCH" });
  }
}
@action({ UUID: "com.xonika9.codex-deck.back" })
export class Back extends JoystickAction {
  constructor(c: DeckController) {
    super(c, "left", { kind: "builtin", name: "back" });
  }
}
@action({ UUID: "com.xonika9.codex-deck.forward" })
export class Forward extends JoystickAction {
  constructor(c: DeckController) {
    super(c, "right", { kind: "builtin", name: "forward" });
  }
}
@action({ UUID: "com.xonika9.codex-deck.sidebar" })
export class Sidebar extends JoystickAction {
  constructor(c: DeckController) {
    super(c, "down", { kind: "builtin", name: "sidebar" });
  }
}
@action({ UUID: "com.xonika9.codex-deck.reasoning" })
export class Reasoning extends EncoderAction {}
@action({ UUID: "com.xonika9.codex-deck.reasoning-down" })
export class ReasoningDown extends ReasoningAdjustmentAction {
  constructor(c: DeckController) {
    super(c, "decrease");
  }
}
@action({ UUID: "com.xonika9.codex-deck.reasoning-up" })
export class ReasoningUp extends ReasoningAdjustmentAction {
  constructor(c: DeckController) {
    super(c, "increase");
  }
}

@action({ UUID: "com.xonika9.codex-deck.keycap-fast" })
export class KeycapFast extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "FAST");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-approve" })
export class KeycapApprove extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "APPR");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-reject" })
export class KeycapReject extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "REJ");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-split" })
export class KeycapSplit extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "SPLIT");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-new-task" })
export class KeycapNewTask extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "NEW");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-reasoning-up" })
export class KeycapReasoningUp extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "MIND+");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-reasoning-down" })
export class KeycapReasoningDown extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "MIND-");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-codex" })
export class KeycapCodex extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "CODEX");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-bug" })
export class KeycapBug extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "BUG");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-openai-docs" })
export class KeycapOpenAiDocs extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "OAI");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-terminal" })
export class KeycapTerminal extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "TERM");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-download" })
export class KeycapDownload extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "DWN");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-archive" })
export class KeycapArchive extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "DEL");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-browser" })
export class KeycapBrowser extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "NAV");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-pin" })
export class KeycapPin extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "MAGIC");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-diff" })
export class KeycapDiff extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "DIFF");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-play" })
export class KeycapPlay extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "PLAY");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-git-commit" })
export class KeycapGitCommit extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "GIT");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-branch" })
export class KeycapBranch extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "BRCH");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-merge" })
export class KeycapMerge extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "MRG");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-pull-request" })
export class KeycapPullRequest extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "PR");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-add-photos" })
export class KeycapAddPhotos extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "PAINT");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-lab" })
export class KeycapLab extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "LAB");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-side-chat" })
export class KeycapSideChat extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "PARTY");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-tasks" })
export class KeycapTasks extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "TIME");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-settings" })
export class KeycapSettings extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "SETUP");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-open-folder" })
export class KeycapOpenFolder extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "FOLD");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-add-files" })
export class KeycapAddFiles extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "UPL");
  }
}
@action({ UUID: "com.xonika9.codex-deck.keycap-skills" })
export class KeycapSkills extends DirectKeycapAction {
  constructor(c: DeckController) {
    super(c, "APPS");
  }
}

@action({ UUID: "com.xonika9.codex-deck.new-task" })
export class NewTask extends FixedKeyAction {
  constructor(controller: DeckController) {
    super(controller, { kind: "local", keycapId: "NEW" });
  }

  override onKeyDown(ev: KeyDownEvent): Promise<void> {
    return runReported(ev.action, "New task failed", () => this.controller.createTask());
  }
}

@action({ UUID: "com.xonika9.codex-deck.host-toggle" })
export class HostToggle extends SingletonAction {
  constructor(private readonly controller: DeckController) {
    super();
  }

  override onWillAppear(ev: WillAppearEvent): void {
    if (ev.action.isKey()) this.controller.registerHostToggle(ev.action);
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.controller.unregisterHostToggle(ev.action);
  }

  override onKeyDown(ev: KeyDownEvent): Promise<void> {
    return runReported(ev.action, "Host toggle failed", () => this.controller.toggleTargetHost());
  }
}

type UsageSettings = { mode?: string; source?: string; topWindow?: string; bottomWindow?: string };

@action({ UUID: "com.xonika9.codex-deck.usage-limit" })
export class UsageLimit extends SingletonAction<UsageSettings> {
  constructor(private readonly controller: DeckController) {
    super();
  }

  override onWillAppear(ev: WillAppearEvent<UsageSettings>): void {
    if (ev.action.isKey()) this.controller.registerUsageLimit(ev.action, parseUsageSettings(ev.payload.settings));
  }

  override onDidReceiveSettings(ev: DidReceiveSettingsEvent<UsageSettings>): void {
    if (ev.action.isKey()) this.controller.updateUsageLimitSettings(ev.action, parseUsageSettings(ev.payload.settings));
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.controller.unregisterUsageLimit(ev.action);
  }
}

@action({ UUID: "com.xonika9.codex-deck.usage-overview" })
export class UsageOverview extends SingletonAction<UsageSettings> {
  constructor(private readonly controller: DeckController) {
    super();
  }

  override onWillAppear(ev: WillAppearEvent<UsageSettings>): void {
    if (ev.action.isKey()) this.controller.registerUsageOverview(ev.action, parseUsageSettings(ev.payload.settings));
  }

  override onDidReceiveSettings(ev: DidReceiveSettingsEvent<UsageSettings>): void {
    if (ev.action.isKey())
      this.controller.updateUsageOverviewSettings(ev.action, parseUsageSettings(ev.payload.settings));
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.controller.unregisterUsageOverview(ev.action);
  }
}

@action({ UUID: "com.xonika9.codex-deck.rate-limit-reset" })
export class RateLimitReset extends SingletonAction {
  constructor(private readonly controller: DeckController) {
    super();
  }

  override onWillAppear(ev: WillAppearEvent): void {
    if (ev.action.isKey()) this.controller.registerRateLimitReset(ev.action);
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.controller.unregisterRateLimitReset(ev.action);
  }
}
