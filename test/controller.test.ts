import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsPromises, { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import streamDeck, { type KeyAction, type TitleParametersDidChangeEvent } from "@elgato/streamdeck";
import type { HostHealth, HostSnapshot, RoutedAgentSlot, TaskSourceName, TaskSourceSet, UsageSnapshot } from "#agents";
import { parseTaskSources, taskSourceNames } from "#agents";
import { CodexMicroRendererBridge, type CodexSource } from "#codex";
import { OpenCodeCollector, type OpenCodeCollectorSnapshot, OpenCodeSource, type OpenCodeTask } from "#opencode";
import {
  Agent1,
  type AgentDisplaySettings,
  DeckController,
  Fast,
  Plan,
  RateLimitReset,
  Reasoning,
  ReasoningUp,
  UsageLimit,
  UsageOverview,
} from "#stream-deck";
import type { T3CodeSource } from "#t3code";
import { agentDeckStateRoot } from "../src/runtime/paths.js";
import { createMicroSnapshot, host } from "./support/micro-snapshot.js";

const snapshot = createMicroSnapshot();

/** Stands in for the Codex source boundary; the controller only sees its public surface. */
type CodexStub = {
  localHost?: typeof host;
  localSnapshot?: HostSnapshot;
  localHealth: HostHealth;
  refreshes: number;
  refreshGate?: Promise<void>;
  sends: unknown[][];
  reasoning: string[];
  microBridge: {
    sendAgent: CodexMicroRendererBridge["sendAgent"];
    sendAction: CodexMicroRendererBridge["sendAction"];
    sendJoystick: CodexMicroRendererBridge["sendJoystick"];
    sendEncoder: CodexMicroRendererBridge["sendEncoder"];
    adjustReasoning: CodexMicroRendererBridge["adjustReasoning"];
  };
  start(): Promise<void>;
  refresh(): Promise<void>;
  stop(): void;
};

function createCodexStub(): CodexStub {
  const stub: CodexStub = {
    localHost: host,
    localSnapshot: undefined,
    localHealth: { state: "connecting", reason: "awaiting-snapshot", changedAt: 1 },
    refreshes: 0,
    sends: [],
    reasoning: [],
    microBridge: {
      sendAgent: async (...args) => {
        stub.sends.push(args.slice(0, 3));
      },
      sendAction: async (...args) => {
        stub.sends.push(args);
      },
      sendJoystick: async (...args) => {
        stub.sends.push(args);
      },
      sendEncoder: async (...args) => {
        stub.sends.push(["ENC", ...args]);
      },
      adjustReasoning: async (direction) => {
        stub.reasoning.push(direction);
      },
    },
    async start() {},
    async refresh() {
      stub.refreshes++;
      await stub.refreshGate;
    },
    stop() {},
  };
  return stub;
}

/** Real OpenCode source logic, but a demand change never starts a real collector or reads the secret store. */
class OfflineOpenCodeSource extends OpenCodeSource {
  override syncDemand(_source: TaskSourceSet, hostIdentity: typeof host | undefined, stopped: boolean): Promise<void> {
    return super.syncDemand(new Set<TaskSourceName>(["Codex"]), hostIdentity, stopped);
  }
}

type T3Stub = Pick<T3CodeSource, "slots" | "health" | "syncDemand" | "refresh" | "stop" | "open" | "subscribe"> & {
  opens: RoutedAgentSlot[];
};

/** The controller receives a source acknowledgement; T3 environment and revision rules have their own owner tests. */
function createT3Stub(foreground: () => Promise<void> = async () => {}): T3Stub {
  const listeners = new Set<() => void>();
  const stub: T3Stub = {
    slots: [],
    health: { state: "connecting", reason: "awaiting-snapshot", changedAt: 1 },
    opens: [],
    syncDemand() {},
    async refresh() {},
    stop() {},
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async open(assignment) {
      stub.opens.push(assignment);
      await foreground();
      stub.slots = [];
      for (const listener of listeners) listener();
      return true;
    },
  };
  return stub;
}

type Deck = {
  controller: DeckController;
  codex: CodexStub;
  openCode: OpenCodeSource;
  t3Code: T3Stub;
  t3Usage: T3UsageStub;
};

function createT3UsageStub(): T3UsageStub {
  const stub: T3UsageStub = {
    snapshots: {},
    health: { state: "connecting", reason: "awaiting-snapshot", changedAt: 1 },
    refreshCalls: 0,
    stopCalls: 0,
    async refresh() {
      stub.refreshCalls++;
      await stub.refreshGate;
    },
    stop() {
      stub.stopCalls++;
    },
  };
  return stub;
}

type T3UsageStub = {
  snapshots: Partial<Record<"t3-codex" | "t3-claude" | "t3-opencode", UsageSnapshot>>;
  stale?: Partial<Record<"t3-codex" | "t3-claude" | "t3-opencode", boolean>>;
  health: HostHealth;
  refreshCalls: number;
  stopCalls: number;
  refreshGate?: Promise<void>;
  refresh(): Promise<void>;
  stop(): void;
};

function createDeck(
  options: {
    foregroundOpenCode?: () => Promise<void>;
    foregroundT3Code?: () => Promise<void>;
    realOpenCode?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): Deck {
  const codex = createCodexStub();
  const openCode = options.realOpenCode
    ? new OpenCodeSource(() => {}, options.foregroundOpenCode)
    : new OfflineOpenCodeSource(() => {}, options.foregroundOpenCode);
  const t3Code = createT3Stub(options.foregroundT3Code);
  const t3Usage = createT3UsageStub();
  const controller = new DeckController(
    {
      codex: codex as unknown as CodexSource,
      openCode,
      t3Code: t3Code as unknown as T3CodeSource,
      t3Usage,
    },
    options.platform ?? "darwin",
  );
  return { controller, codex, openCode, t3Code, t3Usage };
}

async function isolateHome(context: TestContext): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "codex-deck-home-"));
  const original = process.env.HOME;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  process.env.HOME = home;
  process.env.LOCALAPPDATA = home;
  context.after(async () => {
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

/** Starts the controller through its public lifecycle with persisted global settings and an isolated home. */
async function startDeck(
  context: TestContext,
  deck: Deck,
  options: { settings?: AgentDisplaySettings; mockTimers?: boolean; codexBarAge?: number } = {},
): Promise<string> {
  if (options.mockTimers) context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(streamDeck.settings, "getGlobalSettings", (async () => options.settings ?? {}) as never);
  const home = await isolateHome(context);
  if (options.codexBarAge !== undefined) {
    // The macOS poll reads CodexBar's widget snapshot from the home directory.
    const directory = join(home, "Library", "Application Support", "CodexBar");
    await mkdir(directory, { recursive: true });
    const entry = {
      provider: "codex",
      updatedAt: Date.now() - options.codexBarAge,
      primary: { usedPercent: 41, windowMinutes: 300 },
    };
    await writeFile(join(directory, "widget-snapshot.json"), JSON.stringify({ entries: [entry] }), { mode: 0o600 });
  }
  context.after(() => deck.controller.stop());
  await deck.controller.start();
  await drain();
  return home;
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const realSleep = sleep;

/** Lets any fire-and-forget work queued by a call reach the source before a negative assertion. */
async function drain(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await settle();
}

async function eventually(check: () => void): Promise<void> {
  const deadline = performance.now() + 5_000;
  for (let attempt = 0; attempt < 1_000 && performance.now() < deadline; attempt++) {
    try {
      return check();
    } catch {
      await realSleep(5);
    }
  }
  check();
}

/** One poll interval of the started controller; resolves once the source poll has been reached and drained. */
async function poll(context: TestContext, deck: Deck): Promise<void> {
  const before = deck.codex.refreshes;
  context.mock.timers.tick(1_200);
  await eventually(() => assert.equal(deck.codex.refreshes, before + 1));
  await drain();
}

type FakeKey = {
  images: string[];
  titles: string[];
  alerts: () => number;
  action: KeyAction<Record<string, never>>;
  event: never;
};

function fakeKey(id: string, options: { onAlert?: () => void } = {}): FakeKey {
  const images: string[] = [];
  const titles: string[] = [];
  let alerts = 0;
  const action = {
    id,
    isKey: () => true,
    setImage: async (image: string) => {
      images.push(decodeURIComponent(image));
    },
    setTitle: async (title: string) => {
      titles.push(title);
    },
    showAlert: async () => {
      alerts++;
      options.onAlert?.();
    },
    showOk: async () => assert.fail("no Agent or reset key acknowledges with showOk"),
  };
  return {
    images,
    titles,
    alerts: () => alerts,
    action: action as unknown as KeyAction<Record<string, never>>,
    event: { action } as never,
  };
}

function registerAgents(controller: DeckController, count: number): FakeKey[] {
  return Array.from({ length: count }, (_, slot) => {
    const key = fakeKey(`agent-${slot}`);
    controller.registerAgent(slot, key.action);
    return key;
  });
}

/** What a rendered Agent key shows: its wrapped title lines, or "black" for an intentionally blank key. */
function keyLabel(image: string | undefined): string {
  if (image === undefined) return "<never rendered>";
  if (/<rect width="144" height="144" fill="#000000"\/>/.test(image)) return "black";
  const lines = [...image.matchAll(/<text([^>]*)>([^<]*)<\/text>/g)]
    .filter((line) => !line[1]!.includes('font-size="11"'))
    .map((line) => line[2]!);
  return lines.join(" ") || "<no title>";
}

const labels = (keys: FakeKey[]) => keys.map((key) => keyLabel(key.images.at(-1)));

const keycapMarkerSvg = (marker: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20H2z" data-marker="${marker}"/></svg>`;

async function renderedKeyImage(key: FakeKey): Promise<string> {
  // Poll on real wall-clock timers even when a test mocks setTimeout and calls syncBuiltinESMExports().
  const deadline = performance.now() + 5_000;
  for (let attempt = 0; attempt < 1_000 && key.images.length === 0 && performance.now() < deadline; attempt++) {
    await realSleep(5);
  }
  assert.equal(key.images.length, 1, "the fixed key renders one image");
  return key.images[0]!;
}

const BLACK = ["black", "black", "black", "black"];

function openCodeCollector(handlers: {
  tasks: () => OpenCodeTask[];
  acknowledgeTask?: OpenCodeCollector["acknowledgeTask"];
  publishTaskViewed?: OpenCodeCollector["publishTaskViewed"];
}): OpenCodeCollector {
  const collector = {
    acknowledgeTask: handlers.acknowledgeTask ?? (() => true),
    publishTaskViewed: handlers.publishTaskViewed ?? (async () => true),
    snapshot: (): OpenCodeCollectorSnapshot => ({
      version: 1,
      observedAt: Date.now(),
      connections: [
        {
          connectionId: "opaque-connection",
          health: "ready",
          complete: true,
          observedAt: Date.now(),
          tasks: handlers.tasks(),
        },
      ],
    }),
    stop: async () => {},
  };
  return collector as unknown as OpenCodeCollector;
}

test("active queue empty press stays a no-op across queue disable and a filled release", async () => {
  const deck = createDeck();
  const first = fakeKey("first-key", { onAlert: () => assert.fail("an empty press must not alert") });

  await assert.rejects(deck.controller.sendAgent(0, 1, { id: "first-key" }), /No Codex task is assigned/);
  deck.controller.setAgentDisplaySettings({ activeQueueEnabled: true });
  await settle();

  const action = new Agent1(deck.controller);
  await action.onKeyDown(first.event);
  deck.codex.localSnapshot = { host, snapshot: createMicroSnapshot(), observedAt: Date.now() };
  deck.controller.registerAgent(0, first.action);
  deck.controller.setAgentDisplaySettings({ activeQueueEnabled: false });
  await settle();
  assert.equal(keyLabel(first.images.at(-1)), "Task 1", "the key is filled by the time of the release");
  await action.onKeyUp(first.event);

  assert.deepEqual(deck.codex.sends, []);
  assert.equal(first.alerts(), 0);
});

test("active queue black empty press stays a no-op for an empty slot", async () => {
  const deck = createDeck();
  deck.controller.setAgentDisplaySettings({ activeQueueEnabled: true });
  await settle();

  await deck.controller.sendAgent(0, 1, { id: "first-key" });
  await deck.controller.sendAgent(0, 0, { id: "first-key" });

  assert.deepEqual(deck.codex.sends, []);
});

test("controller applies the active queue only after host routing and preserves native order by default", async (context) => {
  const input = createMicroSnapshot();
  input.slots.forEach((slot) => {
    slot.status = "idle";
    slot.selected = false;
  });
  input.slots[1]!.status = "working";
  input.slots[4]!.status = "working";
  input.slots[1]!.activityAt = 100;
  input.slots[4]!.activityAt = 200;
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  const keys = registerAgents(deck.controller, 6);

  await startDeck(context, deck);
  assert.deepEqual(labels(keys), ["Task 1", "Task 2", "Task 3", "Task 4", "Task 5", "Task 6"]);

  deck.controller.setAgentDisplaySettings({ activeQueueEnabled: true });
  await settle();
  assert.deepEqual(labels(keys), ["Task 2", "Task 5", "black", "black", "black", "black"]);
});

test("All queue drops stopped local Codex tasks before assigning the first key to OpenCode", async () => {
  const foregroundCalls: string[] = [];
  const deck = createDeck({
    foregroundOpenCode: async () => {
      foregroundCalls.push("foreground");
    },
  });
  deck.controller.setAgentDisplaySettings({ taskSource: "All" });
  await settle();
  const staleSnapshot = createMicroSnapshot();
  staleSnapshot.slots[0]!.status = "complete";
  staleSnapshot.slots[0]!.activityAt = 100;
  deck.codex.localSnapshot = { host, snapshot: staleSnapshot, observedAt: Date.now() };
  deck.codex.localHealth = { state: "degraded", reason: "codex-not-running", changedAt: Date.now() };
  deck.openCode.openCodeHealth = { state: "ready", changedAt: Date.now() };
  deck.openCode.openCodeSlots = [
    {
      id: 0,
      sourceSlot: 0,
      taskSource: "opencode",
      host,
      threadKey: "connection\0session",
      title: "OpenCode task",
      status: "complete",
      selected: false,
      activityAt: 200,
      observedAt: Date.now(),
    },
  ];
  deck.codex.microBridge.sendAgent = async () => {
    throw new Error("Stopped Codex must not receive a press");
  };
  const first = fakeKey("first-key");
  const second = fakeKey("second-key");
  deck.controller.registerAgent(1, second.action);
  const action = new Agent1(deck.controller);
  action.onWillAppear(first.event);
  deck.controller.setAgentDisplaySettings({ taskSource: "All", activeQueueEnabled: true });
  await settle();

  await action.onKeyDown(first.event);
  await action.onKeyUp(first.event);

  assert.match(first.images.at(-1)!, /data-agent-host="O"/);
  assert.equal(keyLabel(first.images.at(-1)), "OpenCode task");
  assert.equal(keyLabel(second.images.at(-1)), "black", "the stopped Codex task is not shown behind OpenCode");
  assert.equal(first.alerts(), 0);
  assert.deepEqual(foregroundCalls, ["foreground"]);
});

test("a Codex plus T3 selection shows T3 candidates without OpenCode", async () => {
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: createMicroSnapshot(), observedAt: Date.now() };
  deck.codex.localHealth = { state: "degraded", reason: "codex-not-running", changedAt: Date.now() };
  deck.openCode.openCodeHealth = { state: "ready", changedAt: Date.now() };
  deck.openCode.openCodeSlots = [
    {
      id: 0,
      sourceSlot: 0,
      taskSource: "opencode",
      host,
      threadKey: "connection\0session",
      title: "OpenCode task",
      status: "complete",
      selected: false,
      activityAt: 200,
      observedAt: Date.now(),
    },
  ];
  deck.t3Code.health = { state: "ready", changedAt: Date.now() };
  deck.t3Code.slots = [
    {
      id: 0,
      sourceSlot: 0,
      taskSource: "t3code",
      host,
      threadKey: "thread",
      title: "T3 task",
      status: "working",
      selected: false,
      activityAt: 100,
      observedAt: Date.now(),
    },
  ];
  const keys = registerAgents(deck.controller, 2);
  deck.controller.setAgentDisplaySettings({ taskSources: ["Codex", "T3 Code"] });
  await settle();
  assert.deepEqual(labels(keys), ["T3 task", "black"]);
});

test("all task sources render malformed and XML-sensitive titles safely", async () => {
  const deck = createDeck();
  deck.controller.setAgentDisplaySettings({ taskSource: "All" });
  await settle();
  const title = "A\uD800B\uDC00C\u0000D\u0001E&😀";
  const expected = "A\uFFFDB\uFFFDC D E&amp;😀";
  const codexSnapshot = createMicroSnapshot();
  codexSnapshot.slots = [{ ...codexSnapshot.slots[0]!, title }];
  deck.codex.localSnapshot = { host, snapshot: codexSnapshot, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  deck.openCode.openCodeHealth = { state: "ready", changedAt: Date.now() };
  deck.openCode.openCodeSlots = [
    {
      id: 0,
      sourceSlot: 0,
      taskSource: "opencode",
      host,
      threadKey: "connection\0session",
      title,
      status: "working",
      selected: false,
      activityAt: 200,
      observedAt: Date.now(),
    },
  ];
  deck.t3Code.health = { state: "ready", changedAt: Date.now() };
  deck.t3Code.slots = [
    {
      id: 0,
      sourceSlot: 0,
      taskSource: "t3code",
      host,
      threadKey: "thread",
      title,
      status: "working",
      selected: false,
      activityAt: 200,
      observedAt: Date.now(),
    },
  ];
  const keys = registerAgents(deck.controller, 3);
  deck.controller.setAgentDisplaySettings({ taskSource: "All", activeQueueEnabled: true });
  await settle();
  assert.deepEqual(labels(keys), [expected, expected, expected]);
  for (const key of keys) {
    const image = key.images.at(-1)!;
    assert.equal(image.includes("\u0000"), false, "NUL is removed");
    assert.equal(image.includes("\u0001"), false, "control character is removed");
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(image),
      false,
      "image is well-formed UTF-16",
    );
  }
});

test("a Codex-only set keeps the saved queue preference off", async (context) => {
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: createMicroSnapshot(), observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { settings: { taskSources: ["Codex"], activeQueueEnabled: false } });
  const keys = registerAgents(deck.controller, 2);
  await settle();
  assert.deepEqual(labels(keys), ["Task 1", "Task 2"], "the queue stays off for a Codex-only set");
});

const ROUTED_SOURCE_CASES: ReadonlyArray<{
  name: string;
  settings: Record<string, unknown>;
  macLabels: string[];
  macSources: string[];
  windowsLabels?: string[];
}> = [
  {
    name: "legacy All",
    settings: { taskSource: "All" },
    macLabels: ["OpenCode task", "T3 task", "Task 1"],
    macSources: ["Codex", "OpenCode", "T3 Code"],
  },
  {
    name: "all three sources array",
    settings: { taskSources: ["Codex", "OpenCode", "T3 Code"] },
    macLabels: ["OpenCode task", "T3 task", "Task 1"],
    macSources: ["Codex", "OpenCode", "T3 Code"],
  },
  {
    name: "legacy Both",
    settings: { taskSource: "Both" },
    macLabels: ["OpenCode task", "T3 task", "Task 1"],
    macSources: ["Codex", "OpenCode", "T3 Code"],
  },
  {
    name: "OpenCode alone",
    settings: { taskSource: "OpenCode" },
    macLabels: ["OpenCode task", "black", "black"],
    macSources: ["OpenCode"],
  },
  {
    name: "T3 Code alone",
    settings: { taskSource: "T3 Code" },
    macLabels: ["T3 task", "black", "black"],
    macSources: ["T3 Code"],
  },
  {
    name: "mixed Codex and T3 array",
    settings: { taskSources: ["Codex", "T3 Code"] },
    macLabels: ["T3 task", "Task 1", "black"],
    macSources: ["Codex", "T3 Code"],
  },
  {
    name: "mixed OpenCode and T3 array",
    settings: { taskSources: ["OpenCode", "T3 Code"] },
    macLabels: ["OpenCode task", "T3 task", "black"],
    macSources: ["OpenCode", "T3 Code"],
  },
  {
    name: "malformed empty array",
    settings: { taskSources: [] },
    macLabels: ["Task 1", "Task 2", "Task 3"],
    macSources: ["Codex"],
  },
  {
    name: "malformed non-array taskSources",
    settings: { taskSources: "All" },
    macLabels: ["Task 1", "Task 2", "Task 3"],
    macSources: ["Codex"],
  },
  {
    name: "malformed garbage array",
    settings: { taskSources: ["bogus", null, 7], taskSource: "OpenCode" },
    macLabels: ["Task 1", "Task 2", "Task 3"],
    macSources: ["Codex"],
  },
  {
    name: "legacy All with saved queue on",
    settings: { taskSource: "All", activeQueueEnabled: true },
    macLabels: ["OpenCode task", "T3 task", "Task 1"],
    macSources: ["Codex", "OpenCode", "T3 Code"],
    windowsLabels: ["Task 1", "black", "black"],
  },
  {
    name: "Codex only with saved queue on",
    settings: { taskSource: "Codex", activeQueueEnabled: true },
    macLabels: ["Task 1", "black", "black"],
    macSources: ["Codex"],
    windowsLabels: ["Task 1", "black", "black"],
  },
];

for (const platform of ["darwin", "win32"] as const) {
  for (const phase of ["startup", "settings change"] as const) {
    for (const item of ROUTED_SOURCE_CASES) {
      test(`controller ${platform} ${phase} routes ${item.name}`, async (context) => {
        const platformHost = { ...host, platform: platform === "darwin" ? ("darwin" as const) : ("win32" as const) };
        const input = createMicroSnapshot();
        input.slots.forEach((slot) => {
          slot.status = "idle";
          slot.selected = false;
        });
        input.slots[0]!.status = "working";
        const tasks: RoutedAgentSlot[] = [
          {
            id: 0,
            sourceSlot: 0,
            taskSource: "opencode",
            host: platformHost,
            threadKey: "connection\0session",
            title: "OpenCode task",
            status: "attention",
            selected: false,
            activityAt: 100,
            observedAt: Date.now(),
          },
          {
            id: 0,
            sourceSlot: 0,
            taskSource: "t3code",
            host: platformHost,
            threadKey: "thread",
            title: "T3 task",
            status: "attention",
            selected: false,
            activityAt: 200,
            observedAt: Date.now(),
          },
        ];
        const demands: { openCode: string[][]; t3: string[][] } = { openCode: [], t3: [] };
        const deck = createDeck({ platform });
        deck.codex.localHost = platformHost;
        deck.codex.localSnapshot = { host: platformHost, snapshot: input, observedAt: Date.now() };
        deck.codex.localHealth = { state: "ready", changedAt: 1 };
        deck.openCode.openCodeHealth = { state: "ready", changedAt: 1 };
        deck.openCode.openCodeSlots = [tasks[0]!];
        deck.openCode.syncDemand = (async (source) => {
          demands.openCode.push(taskSourceNames(source));
        }) as typeof deck.openCode.syncDemand;
        deck.t3Code.health = { state: "ready", changedAt: 1 };
        deck.t3Code.slots = [tasks[1]!];
        deck.t3Code.syncDemand = (source) => {
          demands.t3.push(taskSourceNames(source));
        };
        const settings = item.settings as AgentDisplaySettings;

        if (phase === "startup") await startDeck(context, deck, { settings });
        else await startDeck(context, deck);
        const keys = registerAgents(deck.controller, 3);
        await drain();
        if (phase === "settings change") {
          deck.controller.setAgentDisplaySettings(settings);
          await drain();
        }

        const expectedSources = platform === "win32" ? ["Codex"] : item.macSources;
        const expectedLabels =
          platform === "win32" ? (item.windowsLabels ?? ["Task 1", "Task 2", "Task 3"]) : item.macLabels;
        assert.deepEqual(labels(keys), expectedLabels);
        assert.deepEqual(demands.openCode.at(-1), expectedSources);
        assert.deepEqual(demands.t3.at(-1), expectedSources);
        if (platform === "win32") {
          for (const seen of demands.openCode) assert.deepEqual(seen, ["Codex"]);
          for (const seen of demands.t3) assert.deepEqual(seen, ["Codex"]);
        }
      });
    }
  }
}

test("controller keeps one working-rank epoch, advances on a higher revision, and resets it on disable", async (context) => {
  const input = createMicroSnapshot();
  input.slots.forEach((slot) => {
    slot.status = "idle";
    slot.selected = false;
  });
  Object.assign(input.slots[0]!, {
    status: "working",
    activityAt: 300,
    ownedByHost: true,
    workStartedAt: 300,
    workStartRevision: 1,
  });
  Object.assign(input.slots[1]!, {
    status: "working",
    activityAt: 200,
    ownedByHost: true,
    workStartedAt: 200,
    workStartRevision: 1,
  });
  Object.assign(input.slots[2]!, {
    status: "working",
    activityAt: 100,
    ownedByHost: true,
    workStartedAt: 100,
    workStartRevision: 1,
  });
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: input, observedAt: 1_000 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  const keys = registerAgents(deck.controller, 3);
  await startDeck(context, deck, { settings: { activeQueueEnabled: true }, mockTimers: true });

  assert.deepEqual(labels(keys), ["Task 1", "Task 2", "Task 3"]);
  Object.assign(input.slots[2]!, { selected: true, title: "Opened", activityAt: 9_000 });
  await poll(context, deck);
  assert.deepEqual(labels(keys), ["Task 1", "Task 2", "Opened"]);
  Object.assign(input.slots[2]!, { workStartedAt: 400, workStartRevision: 2 });
  await poll(context, deck);
  assert.deepEqual(labels(keys), ["Opened", "Task 1", "Task 2"]);

  for (const slot of input.slots.slice(0, 3)) {
    delete slot.workStartedAt;
    delete slot.workStartRevision;
  }
  deck.controller.setAgentDisplaySettings({ activeQueueEnabled: false });
  await settle();
  deck.controller.setAgentDisplaySettings({ activeQueueEnabled: true });
  await settle();
  assert.deepEqual(labels(keys), ["Task 1", "Task 2", "Opened"]);
});

test("active queue settings default off and a change immediately reprojects registered agents", async (context) => {
  const input = createMicroSnapshot();
  input.slots.forEach((slot) => {
    slot.status = "idle";
    slot.selected = false;
  });
  input.slots[0]!.contextUsedPercent = 42;
  input.slots[2]!.status = "working";
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  const keys = registerAgents(deck.controller, 2);
  await startDeck(context, deck);

  assert.deepEqual(labels(keys), ["Task 1", "Task 2"], "the queue is off by default");
  assert.match(keys[0]!.images.at(-1)!, /data-context-used="42"/);

  const futureSettings = { showContextRings: false, futureSetting: "preserved" };
  deck.controller.setAgentDisplaySettings(futureSettings);
  await settle();
  assert.deepEqual(labels(keys), ["Task 1", "Task 2"], "an unrelated option change does not enable the queue");
  assert.doesNotMatch(keys[0]!.images.at(-1)!, /data-context-used/, "the ring option rerenders registered keys");

  deck.controller.setAgentDisplaySettings({ ...futureSettings, activeQueueEnabled: true });
  await settle();
  assert.deepEqual(labels(keys), ["Task 3", "black"]);
});

test("OpenCode task titles render locally and fall back to their content-free alias", async () => {
  const deck = createDeck();
  deck.controller.setAgentDisplaySettings({ taskSource: "OpenCode" });
  await settle();
  const task: OpenCodeTask = {
    source: "opencode",
    connectionId: "opaque-connection",
    sessionId: "opaque-session",
    label: "OpenCode 7",
    displayTitle: "Live chat",
    status: "working",
  };
  deck.openCode.openCodeCollector = openCodeCollector({ tasks: () => [task] });
  const key = fakeKey("opencode-title");
  deck.controller.registerAgent(0, key.action);

  deck.controller.setAgentDisplaySettings({ taskSource: "OpenCode", activeQueueEnabled: true });
  await settle();
  const titled = key.images.at(-1)!;
  assert.match(titled, /Live chat/);
  assert.match(titled, /data-agent-host="O"/);
  assert.match(titled, /data-theme="light"/);

  delete task.displayTitle;
  deck.controller.setAgentDisplaySettings({ taskSource: "OpenCode", activeQueueEnabled: false });
  await settle();
  assert.match(key.images.at(-1)!, /OpenCode 7/);
  assert.doesNotMatch(key.images.at(-1)!, /Live chat/);
});

test("a Micro key follows assignments, clears an emptied slot once, and survives a missing snapshot", async (context) => {
  await isolateHome(context);
  const deck = createDeck();
  const key = fakeKey("micro-slot");
  const render = async () => {
    await deck.controller.toggleTargetHost();
    await drain();
  };
  const setLayout = (keycapId: string) => {
    const input = createMicroSnapshot();
    input.layout.slots.ACT06 = { keycapId };
    deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
  };

  setLayout("FAST");
  deck.controller.registerMicroAction("ACT06", key.action);
  await render();
  await eventually(() => assert.equal(key.images.length, 1));
  assert.match(key.images[0]!, />FAST</);

  setLayout("");
  await render();
  await eventually(() => assert.equal(key.images.length, 2));
  assert.notEqual(key.images[1], key.images[0]);
  assert.doesNotMatch(key.images[1]!, />FAST</);
  assert.equal(keyLabel(key.images[1]), "<no title>");

  await render();
  assert.equal(key.images.length, 2, "the neutral image is deduplicated");

  setLayout("APPR");
  await render();
  await eventually(() => assert.equal(key.images.length, 3));
  assert.match(key.images[2]!, />APPR</);

  deck.codex.localSnapshot = undefined;
  await render();
  assert.equal(key.images.length, 3, "a missing snapshot leaves the last image in place");
});

test("usage keys use the light theme when Codex has no renderer snapshot", async () => {
  const deck = createDeck();
  deck.codex.localHealth = { state: "degraded", reason: "codex-not-running", changedAt: 1 };
  const limit = fakeKey("usage-limit");

  deck.controller.registerUsageLimit(limit.action, {
    source: "codex-auto",
    mode: "five-hour",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await settle();

  assert.match(limit.images.at(-1)!, /data-theme="light"/);
});

test("pressing a terminal OpenCode task acknowledges that result after foregrounding", async () => {
  const order: string[] = [];
  const foregrounded: string[] = [];
  const acknowledged: string[] = [];
  const published: string[] = [];
  const deck = createDeck({
    foregroundOpenCode: async () => {
      order.push("foreground");
      foregrounded.push("foregrounded");
    },
  });
  deck.controller.setAgentDisplaySettings({ taskSource: "OpenCode" });
  await settle();
  const terminalAt = Date.now();
  let visible = true;
  deck.openCode.openCodeCollector = openCodeCollector({
    tasks: () =>
      visible
        ? [
            {
              source: "opencode",
              connectionId: "opaque-connection",
              sessionId: "opaque-session",
              label: "Finished task",
              status: "complete",
              terminalAt,
            },
          ]
        : [],
    acknowledgeTask(connectionId, sessionId, at) {
      order.push("acknowledge");
      acknowledged.push(`${connectionId}:${sessionId}:${at}`);
      visible = false;
      return true;
    },
    async publishTaskViewed(connectionId, sessionId) {
      order.push("publish");
      published.push(`${connectionId}:${sessionId}`);
      throw new Error("API unavailable");
    },
  });
  const key = fakeKey("first-key", { onAlert: () => assert.fail("API failure must remain best-effort") });
  const action = new Agent1(deck.controller);
  action.onWillAppear(key.event);
  deck.controller.setAgentDisplaySettings({ taskSource: "OpenCode", activeQueueEnabled: true });
  await settle();
  assert.equal(keyLabel(key.images.at(-1)), "Finished task");

  await action.onKeyDown(key.event);
  await action.onKeyUp(key.event);

  assert.deepEqual(order, ["foreground", "acknowledge", "publish"]);
  assert.deepEqual(foregrounded, ["foregrounded"]);
  assert.deepEqual(acknowledged, [`opaque-connection:opaque-session:${terminalAt}`]);
  assert.deepEqual(published, ["opaque-connection:opaque-session"]);
  assert.equal(keyLabel(key.images.at(-1)), "black", "the acknowledged result leaves the queue");
});

test("healthy queue gaps render black, unavailable diagnostics remain distinct, and duplicate images are suppressed", async () => {
  const deck = createDeck();
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  deck.controller.setAgentDisplaySettings({ activeQueueEnabled: true });
  await settle();
  const key = fakeKey("empty-agent");

  deck.controller.registerAgent(0, key.action);
  await settle();
  await deck.controller.toggleTargetHost();
  assert.equal(key.images.length, 1);
  assert.match(key.images[0]!, /fill="#000000"/);

  const diagnostics = [
    { state: "degraded", title: /Signals[\s\S]*uncertain/ },
    { state: "offline", title: /Host[\s\S]*offline/ },
    { state: "connecting", title: /Connecting/ },
  ] as const;
  for (const diagnosticCase of diagnostics) {
    deck.codex.localHealth = { state: diagnosticCase.state, reason: "local-bridge-unavailable", changedAt: 1 };
    await deck.controller.toggleTargetHost();
    const diagnostic = key.images.at(-1)!;
    assert.match(diagnostic, diagnosticCase.title);
    assert.match(diagnostic, new RegExp(`data-agent-host-health="${diagnosticCase.state}"`));
    assert.doesNotMatch(diagnostic, /fill="#000000"\/>(?:<\/svg>)?$/);
  }
  assert.equal(key.images.length, 4);
});

test("only working and input Agent keys advance their animation frame between polls", async (context) => {
  const input = createMicroSnapshot();
  input.slots[1]!.status = "awaiting-approval";
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  const keys = registerAgents(deck.controller, 3);
  await startDeck(context, deck, { mockTimers: true });
  const before = keys.map((key) => key.images.length);

  context.mock.timers.tick(400);
  await settle();
  assert.deepEqual(
    keys.map((key) => key.images.length),
    before,
    "no animated key renders a new frame before 500 ms",
  );

  context.mock.timers.tick(100);
  await settle();

  assert.equal(keys[0]!.images.length, before[0]! + 1, "the working key renders one frame after 500 ms");
  assert.notEqual(keys[0]!.images.at(-1), keys[0]!.images.at(-2));
  assert.equal(keys[1]!.images.length, before[1]! + 1, "the input key renders one frame after 500 ms");
  assert.equal(keys[2]!.images.length, before[2], "the idle key is not redrawn");
  assert.equal(deck.codex.refreshes, 1, "animation frames do not poll the source");
});

test("an animated Agent key receives at most 20 images in ten seconds", async (context) => {
  const input = createMicroSnapshot();
  for (const slot of input.slots) {
    slot.status = "idle";
    slot.selected = false;
  }
  input.slots[0]!.status = "working";
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  const keys = registerAgents(deck.controller, 2);
  await startDeck(context, deck, { mockTimers: true });
  await drain();
  const before = keys[0]!.images.length;

  for (let tick = 0; tick < 100; tick++) {
    context.mock.timers.tick(100);
    await drain();
  }

  const images = keys[0]!.images.length - before;
  context.diagnostic(JSON.stringify({ seconds: 10, images }));
  assert.ok(images <= 20, `one animated key received ${images} images in ten seconds`);
  assert.match(keys[1]!.images.at(-1)!, /data-agent-motion="idle"/, "the idle key never starts animating");
});

test("an unregistered animated Agent key receives no further images while the timer continues", async (context) => {
  const input = createMicroSnapshot();
  for (const slot of input.slots) {
    slot.status = "idle";
    slot.selected = false;
  }
  input.slots[0]!.status = "working";
  input.slots[1]!.status = "working";
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { mockTimers: true });
  const gone = fakeKey("gone-agent");
  const stays = fakeKey("stays-agent");
  deck.controller.registerAgent(0, gone.action);
  deck.controller.registerAgent(1, stays.action);
  await drain();
  context.mock.timers.tick(500);
  await drain();
  assert.ok(gone.images.length >= 2, "the animated key renders frames before it disappears");

  deck.controller.unregisterAgent(gone.action);
  const removed = gone.images.length;
  const staysBefore = stays.images.length;
  for (let tick = 0; tick < 4; tick++) {
    context.mock.timers.tick(500);
    await drain();
  }

  assert.equal(gone.images.length, removed, "an unregistered key receives no further animation images");
  assert.ok(stays.images.length > staysBefore, "the animation timer keeps advancing the key that stays");
});

test("a status change renders without advancing the animation timer", async (context) => {
  const idle = createMicroSnapshot();
  for (const slot of idle.slots) {
    slot.status = "idle";
    slot.selected = false;
  }
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: idle, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { mockTimers: true });
  const key = fakeKey("status-change");
  deck.controller.registerAgent(0, key.action);
  await drain();
  assert.match(key.images.at(-1)!, /data-agent-motion="idle"/);

  const working = structuredClone(idle);
  working.slots[0]!.status = "working";
  await deck.controller.sendAgent(0, 1, { id: key.action.id });
  deck.codex.localSnapshot = { host, snapshot: working, observedAt: Date.now() };
  await deck.controller.sendAgent(0, 0, { id: key.action.id });
  await drain();

  const changed = key.images.at(-1)!;
  assert.match(changed, /data-agent-motion="working"/, "the new status reaches the key before any animation frame");
  assert.match(changed, /x="15.00" y="21"/, "the status render keeps the current animation frame");
});

test("an assigned titleless thread renders New chat on a ready host and an unassigned slot renders Not assigned", async (context) => {
  const input = createMicroSnapshot();
  input.slots = [{ id: 0, threadKey: input.slots[0]!.threadKey, title: null, status: "idle", selected: false }];
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  const keys = registerAgents(deck.controller, 2);
  await startDeck(context, deck);

  assert.deepEqual(labels(keys), ["New chat", "Not assigned"]);

  deck.codex.localHealth = { state: "degraded", reason: "local-bridge-unavailable", changedAt: 2 };
  await deck.controller.toggleTargetHost();
  assert.match(keys[0]!.images.at(-1)!, /Signals[\s\S]*uncertain/, "an unready host does not promise a new chat");
});

test("only local codex-not-running blanks the first four Agent keys", async () => {
  const deck = createDeck();
  deck.codex.localHealth = { state: "degraded", reason: "codex-not-running", changedAt: 1 };
  const keys = registerAgents(deck.controller, 5);
  await settle();

  assert.deepEqual(labels(keys).slice(0, 4), BLACK);
  assert.match(keys[4]!.images.at(-1)!, /Signals[\s\S]*uncertain/);

  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await deck.controller.toggleTargetHost();
  assert.equal(keyLabel(keys[0]!.images.at(-1)), "Not assigned");

  deck.codex.localHealth = { state: "degraded", reason: "local-bridge-unavailable", changedAt: 1 };
  await deck.controller.toggleTargetHost();
  assert.match(keys[0]!.images.at(-1)!, /Signals[\s\S]*uncertain/);
});

for (const disappear of [false, true]) {
  test(`identical Agent instances isolate captured presses${disappear ? " after disappearance" : " across queue churn"}`, async (context) => {
    const original = createMicroSnapshot();
    const replacement = createMicroSnapshot();
    for (const input of [original, replacement]) {
      input.slots.forEach((slot) => {
        slot.status = "idle";
        slot.selected = false;
      });
    }
    original.slots[0]!.status = "working";
    replacement.slots[1]!.status = "working";
    const originalKey = original.slots[0]!.threadKey;
    const replacementKey = replacement.slots[1]!.threadKey;
    const deck = createDeck();
    deck.codex.localSnapshot = { host, snapshot: original, observedAt: 1_000 };
    deck.codex.localHealth = { state: "ready", changedAt: 1 };
    await startDeck(context, deck, { settings: { activeQueueEnabled: true }, mockTimers: true });

    const action = new Agent1(deck.controller);
    const first = fakeKey("deck-one");
    const second = fakeKey("deck-two");
    action.onWillAppear(first.event);
    action.onWillAppear(second.event);
    await action.onKeyDown(first.event);
    if (disappear) action.onWillDisappear(first.event);
    deck.codex.localSnapshot = { host, snapshot: replacement, observedAt: 2_000 };
    await poll(context, deck);
    assert.equal(keyLabel(second.images.at(-1)), "Task 2", "the queue now holds the replacement task");
    await action.onKeyDown(second.event);
    await action.onKeyUp(first.event);
    assert.equal(deck.codex.sends.length, 3, "only the captured instance may release its own task");
    await action.onKeyUp(second.event);
    assert.deepEqual(deck.codex.sends, [
      [0, 1, originalKey],
      ...(disappear ? [[0, 0, originalKey]] : []),
      [1, 1, replacementKey],
      ...(disappear ? [] : [[0, 0, originalKey]]),
      [1, 0, replacementKey],
    ]);
  });
}

test("a queued Agent press cancelled before dispatch by disappearance sends neither press nor release", async (context) => {
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot, observedAt: 1_000 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck);
  const gate = defer();
  let gated = false;
  context.mock.method(
    deck.codex.microBridge,
    "sendAgent",
    async (slot: number, act: 0 | 1, threadKey?: string, signal?: AbortSignal) => {
      if (!gated) {
        gated = true;
        await gate.promise;
      }
      if (signal?.aborted) return;
      deck.codex.sends.push([slot, act, threadKey]);
    },
  );
  const down = deck.controller.sendAgent(0, 1, { id: "pending-disappear" });
  await drain();
  const up = deck.controller.sendAgent(0, 0, { id: "pending-disappear" });
  const queuedDown = deck.controller.sendAgent(0, 1, { id: "pending-disappear" });
  const queuedUp = deck.controller.sendAgent(0, 0, { id: "pending-disappear" });
  await drain();
  deck.controller.unregisterAgent({ id: "pending-disappear" });
  gate.resolve();
  await Promise.all([down, up, queuedDown, queuedUp]);
  await drain();
  const threadKey = snapshot.slots[0]!.threadKey;
  assert.deepEqual(deck.codex.sends, [
    [0, 1, threadKey],
    [0, 0, threadKey],
  ]);
});

test("disappearance while a dispatched native Agent press awaits activation still releases it", async (context) => {
  const deck = createDeck();
  const bridge = new CodexMicroRendererBridge(() => {});
  const internals = bridge as unknown as BridgeInternals;
  deck.codex.microBridge = bridge;
  deck.codex.localSnapshot = { host, snapshot, observedAt: 1_000 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck);
  const phases: number[] = [];
  const activationStarted = defer();
  const activationGate = defer();
  internals.lastSnapshot = snapshot;
  internals.refresh = async () => snapshot;
  internals.dispatch = async (_type, payload) => {
    phases.push(payload.event.act);
  };
  internals.ensureThreadActivated = async () => {
    activationStarted.resolve();
    await activationGate.promise;
  };
  const down = deck.controller.sendAgent(0, 1, { id: "in-flight-native" });
  await activationStarted.promise;
  assert.deepEqual(phases, [1], "the press reached the native transport before activation finishes");
  deck.controller.unregisterAgent({ id: "in-flight-native" });
  activationGate.resolve();
  await down;
  await drain();
  assert.deepEqual(phases, [1, 0]);
  await deck.controller.sendAgent(0, 0, { id: "in-flight-native" });
  await drain();
  assert.deepEqual(phases, [1, 0], "a late release after disappearance sends no duplicate");
});

test("startup and legacy host action use the local bridge while preserving old private selection files", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-local-startup-"));
  const stateRoot = agentDeckStateRoot(process.platform, root, root);
  try {
    await mkdir(stateRoot, { recursive: true });
    const identity = { ...host, platform: process.platform === "darwin" ? "darwin" : "win32" };
    const privateFiles = {
      "host.json": JSON.stringify(identity),
      "relay-client.json": JSON.stringify({ enabled: true, url: "ws://127.0.0.1:9", token: "test-private-token" }),
      "relay-server.json": JSON.stringify({
        enabled: true,
        listenHost: "127.0.0.1",
        port: 9,
        token: "test-private-token",
      }),
    };
    for (const [name, contents] of Object.entries(privateFiles)) await writeFile(join(stateRoot, name), contents);
    const scriptPath = join(root, "startup.mjs");
    const sourceUrl = (path: string) =>
      JSON.stringify(pathToFileURL(fileURLToPath(new URL(path, import.meta.url))).href);
    const sdkUrl = import.meta.resolve("@elgato/streamdeck");
    await writeFile(
      scriptPath,
      `
      import assert from "node:assert/strict";
      import streamDeck from ${JSON.stringify(sdkUrl)};
      import { DeckController } from ${sourceUrl("../src/stream-deck/controller.ts")};
      import { Agent1, HostToggle } from ${sourceUrl("../src/stream-deck/actions.ts")};
      streamDeck.settings.getGlobalSettings = async () => ({ activeQueueEnabled: false });
      const { CodexSource } = await import(${sourceUrl("../src/codex/index.ts")});
      const { OpenCodeSource } = await import(${sourceUrl("../src/opencode/index.ts")});
      const { T3CodeSource } = await import(${sourceUrl("../src/t3code/index.ts")});
      const sends = [];
      const codex = new CodexSource(() => {});
      codex.microBridge.refresh = async () => (${JSON.stringify(snapshot)});
      codex.microBridge.sendAgent = async (...args) => { sends.push(args.slice(0, 3)); };
      const controller = new DeckController({ codex, openCode: new OpenCodeSource(() => {}), t3Code: new T3CodeSource(() => {}) });
      const images = [];
      const event = { action: { id: "legacy-profile-key", isKey: () => true,
        setImage: async image => images.push(decodeURIComponent(image)), setTitle: async () => {},
        showAlert: async () => { throw new Error("legacy local action alerted"); }
      } };
      try {
        await controller.start();
        while (codex.localHealth.state !== "ready") await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));
        const legacy = new HostToggle(controller);
        legacy.onWillAppear(event);
        await legacy.onKeyDown(event);
        assert.match(images.at(-1), /${identity.platform === "darwin" ? "MAC" : "WIN"}/);
        assert.match(images.at(-1), /data-host-health="ready"/);
        const agent = new Agent1(controller);
        await agent.onKeyDown(event);
        await agent.onKeyUp(event);
        assert.deepEqual(sends, [[0, 1, ${JSON.stringify(snapshot.slots[0]!.threadKey)}], [0, 0, ${JSON.stringify(snapshot.slots[0]!.threadKey)}]]);
        process.stdout.write("LEGACY_STARTUP_SUCCESS\\n");
      } catch (error) { console.error(error); process.exitCode = 1; } finally { controller.stop(); }
    `,
    );
    for (const selection of ["darwin", "win32", "unknown"]) {
      const target = JSON.stringify({ platform: selection });
      await writeFile(join(stateRoot, "control-target.json"), target);
      const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), scriptPath], {
        cwd: root,
        env: { ...process.env, HOME: root, LOCALAPPDATA: root },
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /LEGACY_STARTUP_SUCCESS/);
      assert.equal(await readFile(join(stateRoot, "control-target.json"), "utf8"), target);
      for (const [name, contents] of Object.entries(privateFiles))
        assert.equal(await readFile(join(stateRoot, name), "utf8"), contents);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a delayed OpenCode foreground receipt uses the saved revision and does not publish a rejected acknowledgement", async () => {
  let foregroundReady!: () => void;
  const foreground = new Promise<void>((resolve) => {
    foregroundReady = resolve;
  });
  const deck = createDeck({ foregroundOpenCode: () => foreground });
  deck.controller.setAgentDisplaySettings({ taskSource: "OpenCode" });
  await settle();
  let terminalAt = 100;
  const receipts: unknown[][] = [];
  deck.openCode.openCodeCollector = openCodeCollector({
    tasks: () => [
      {
        source: "opencode",
        connectionId: "connection",
        sessionId: "session",
        label: `Finished ${terminalAt}`,
        status: "complete",
        terminalAt,
      },
    ],
    acknowledgeTask: (...args) => {
      receipts.push(args);
      return false;
    },
    publishTaskViewed: async () => assert.fail("rejected stale revision must not be published"),
  });
  const key = fakeKey("late-key", { onAlert: () => assert.fail("stale revision is a safe no-op") });
  const action = new Agent1(deck.controller);
  action.onWillAppear(key.event);
  deck.controller.setAgentDisplaySettings({ taskSource: "OpenCode", activeQueueEnabled: true });
  await settle();
  assert.equal(keyLabel(key.images.at(-1)), "Finished 100");

  const press = action.onKeyDown(key.event);
  assert.deepEqual(receipts, [], "acknowledgement must wait for foregrounding");
  terminalAt = 200;
  deck.controller.setAgentDisplaySettings({ taskSource: "OpenCode", activeQueueEnabled: false });
  await settle();
  foregroundReady();
  await press;
  await action.onKeyUp(key.event);

  assert.deepEqual(receipts, [["connection", "session", 100]]);
  assert.equal(keyLabel(key.images.at(-1)), "Finished 200", "a newer displayed result remains available");
});

for (const [name, platform, barAge, expected] of [
  ["missing CodexBar snapshot", "darwin", undefined, 73],
  ["stale CodexBar window", "darwin", 300_001, 73],
  ["fresh CodexBar window", "darwin", 0, 41],
  ["Windows renderer usage ignoring CodexBar", "win32", 0, 73],
] as const) {
  test(`usage buttons honor ${name}`, {
    skip:
      platform === "darwin" && barAge !== undefined && process.platform !== "darwin"
        ? "CodexBar windows are read only on macOS"
        : false,
  }, async (context) => {
    const deck = createDeck();
    deck.codex.localHost = { ...host, platform };
    deck.codex.localSnapshot = {
      host: deck.codex.localHost,
      snapshot: {
        ...snapshot,
        usage: {
          windows: [
            {
              id: "five-hour",
              kind: "five-hour",
              usedPercent: 73,
              remainingPercent: 27,
              windowDurationMins: 300,
              resetsAt: null,
            },
          ],
          observedAt: Date.now(),
          resetCreditsAvailable: null,
          resetCreditsApplicable: null,
        },
      },
      observedAt: Date.now(),
    };
    deck.codex.localHealth = { state: "ready", changedAt: Date.now() };
    await startDeck(context, deck, { codexBarAge: barAge });
    const key = fakeKey(platform);
    deck.controller.registerUsageLimit(key.action, {
      source: "codex-auto",
      mode: "five-hour",
      topWindow: "five-hour",
      bottomWindow: "weekly",
      showRemaining: false,
      overviewLayout: "bars",
    });
    await settle();
    const overview = fakeKey(`${platform}-overview`);
    deck.controller.registerUsageOverview(overview.action, {
      source: "codex-auto",
      mode: "auto",
      topWindow: "five-hour",
      bottomWindow: "weekly",
      showRemaining: false,
      overviewLayout: "bars",
    });
    await settle();

    // The CodexBar file read finishes on its own schedule; the latest image is the contract.
    await eventually(() => {
      for (const image of [key.images.at(-1) ?? "", overview.images.at(-1) ?? ""]) {
        assert.match(image, new RegExp(`data-usage-used="${expected}"`));
        assert.match(image, /data-theme="dark"/);
      }
    });
  });
}

for (const [name, platform] of [
  ["macOS", "darwin"],
  ["Windows", "win32"],
] as const) {
  test(`usage keys drop stale bridge quota when Codex stops and recover on ${name}`, async (context) => {
    const deck = createDeck();
    deck.codex.localHost = { ...host, platform };
    const bridgeUsage = (usedPercent: number, credits: number): UsageSnapshot => ({
      windows: [
        {
          id: "five-hour",
          kind: "five-hour",
          usedPercent,
          remainingPercent: 100 - usedPercent,
          windowDurationMins: 300,
          resetsAt: null,
        },
      ],
      observedAt: Date.now(),
      resetCreditsAvailable: credits,
      resetCreditsApplicable: credits,
    });
    deck.codex.localSnapshot = {
      host: deck.codex.localHost,
      snapshot: { ...snapshot, usage: bridgeUsage(73, 2) },
      observedAt: Date.now(),
    };
    deck.codex.localHealth = { state: "ready", changedAt: Date.now() };
    await startDeck(context, deck);

    const settings = {
      mode: "five-hour",
      topWindow: "five-hour",
      bottomWindow: "weekly",
      showRemaining: false,
      overviewLayout: "bars",
    } as const;
    const auto = fakeKey(`${platform}-auto`);
    deck.controller.registerUsageLimit(auto.action, { ...settings, source: "codex-auto" });
    const app = fakeKey(`${platform}-app`);
    deck.controller.registerUsageLimit(app.action, { ...settings, source: "codex-app" });
    const reset = fakeKey(`${platform}-reset`);
    deck.controller.registerRateLimitReset(reset.action);
    await settle();
    assert.match(auto.images.at(-1)!, /data-usage-used="73"/);
    assert.match(app.images.at(-1)!, /data-usage-used="73"/);
    assert.match(reset.images.at(-1)!, /data-reset-credits="2"/);

    deck.codex.localHealth = { state: "degraded", reason: "codex-not-running", changedAt: Date.now() };
    await deck.controller.toggleTargetHost();
    await settle();
    for (const key of [auto, app]) {
      const image = key.images.at(-1)!;
      assert.doesNotMatch(image, /data-usage-used=/);
      assert.match(image, />—<\/text>/);
      assert.match(image, /data-theme="dark"/);
    }
    assert.match(reset.images.at(-1)!, /data-reset-credits="unknown"/);
    assert.match(reset.images.at(-1)!, />—<\/text>/);
    assert.match(reset.images.at(-1)!, /data-theme="dark"/);

    deck.codex.localSnapshot = {
      host: deck.codex.localHost,
      snapshot: { ...snapshot, usage: bridgeUsage(26, 1) },
      observedAt: Date.now(),
    };
    deck.codex.localHealth = { state: "ready", changedAt: Date.now() };
    await deck.controller.toggleTargetHost();
    await settle();
    assert.match(auto.images.at(-1)!, /data-usage-used="26"/);
    assert.match(app.images.at(-1)!, /data-usage-used="26"/);
    assert.match(reset.images.at(-1)!, /data-reset-credits="1"/);
  });
}

test("stopped Codex keeps a fresh CodexBar widget but drops stale bridge credits on macOS", {
  skip: process.platform !== "darwin" ? "CodexBar windows are read only on macOS" : false,
}, async (context) => {
  const deck = createDeck();
  deck.codex.localHost = { ...host, platform: "darwin" };
  deck.codex.localSnapshot = {
    host: deck.codex.localHost,
    snapshot: {
      ...snapshot,
      usage: {
        windows: [
          {
            id: "five-hour",
            kind: "five-hour",
            usedPercent: 73,
            remainingPercent: 27,
            windowDurationMins: 300,
            resetsAt: null,
          },
        ],
        observedAt: Date.now(),
        resetCreditsAvailable: 2,
        resetCreditsApplicable: 2,
      },
    },
    observedAt: Date.now(),
  };
  deck.codex.localHealth = { state: "ready", changedAt: Date.now() };
  await startDeck(context, deck, { codexBarAge: 0 });

  const settings = {
    mode: "five-hour",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    showRemaining: false,
    overviewLayout: "bars",
  } as const;
  const auto = fakeKey("mac-auto-widget");
  deck.controller.registerUsageLimit(auto.action, { ...settings, source: "codex-auto" });
  const app = fakeKey("mac-app-widget");
  deck.controller.registerUsageLimit(app.action, { ...settings, source: "codex-app" });
  const reset = fakeKey("mac-reset-widget");
  deck.controller.registerRateLimitReset(reset.action);
  await eventually(() => {
    assert.match(auto.images.at(-1) ?? "", /data-usage-used="41"/);
    assert.match(app.images.at(-1) ?? "", /data-usage-used="73"/);
    assert.match(reset.images.at(-1) ?? "", /data-reset-credits="2"/);
  });

  deck.codex.localHealth = { state: "degraded", reason: "codex-not-running", changedAt: Date.now() };
  await deck.controller.toggleTargetHost();
  await settle();
  assert.match(auto.images.at(-1)!, /data-usage-used="41"/);
  assert.match(auto.images.at(-1)!, /data-theme="dark"/);
  assert.doesNotMatch(app.images.at(-1)!, /data-usage-used=/);
  assert.match(app.images.at(-1)!, />—<\/text>/);
  assert.match(reset.images.at(-1)!, /data-reset-credits="unknown"/);
  assert.match(reset.images.at(-1)!, />—<\/text>/);

  deck.codex.localHealth = { state: "ready", changedAt: Date.now() };
  await deck.controller.toggleTargetHost();
  await settle();
  assert.match(app.images.at(-1)!, /data-usage-used="73"/);
  assert.match(reset.images.at(-1)!, /data-reset-credits="2"/);
});

function t3UsageSnapshot(windows: UsageSnapshot["windows"]): UsageSnapshot {
  return { windows, observedAt: Date.now(), resetCreditsAvailable: null, resetCreditsApplicable: null };
}

const monthlyNine: UsageSnapshot["windows"] = [
  {
    id: "go_monthly",
    kind: "monthly",
    usedPercent: 9,
    remainingPercent: 91,
    windowDurationMins: 43_200,
    resetsAt: null,
  },
];

test("usage limit renders the chosen T3 source window with its label", async () => {
  const deck = createDeck();
  deck.t3Usage.snapshots = { "t3-opencode": t3UsageSnapshot(monthlyNine) };
  deck.t3Usage.health = { state: "ready", changedAt: Date.now() };
  const key = fakeKey("t3-monthly");
  deck.controller.registerUsageLimit(key.action, {
    source: "t3-opencode",
    mode: "monthly",
    topWindow: "five-hour",
    bottomWindow: "monthly",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await settle();

  const image = key.images.at(-1)!;
  assert.match(image, /data-usage-used="9"/);
  assert.match(image, />M<\/text>/);
});

test("usage keys draw the remaining percent when the key asks for it", async () => {
  const deck = createDeck();
  deck.t3Usage.snapshots = {
    "t3-claude": t3UsageSnapshot([
      {
        id: "five_hour",
        kind: "five-hour",
        usedPercent: 19,
        remainingPercent: 81,
        windowDurationMins: 300,
        resetsAt: null,
      },
      {
        id: "seven_day_fable",
        kind: "weekly-fable",
        usedPercent: 34,
        remainingPercent: 66,
        windowDurationMins: 10_080,
        resetsAt: null,
      },
    ]),
  };
  deck.t3Usage.health = { state: "ready", changedAt: 1 };
  const limit = fakeKey("remaining-limit");
  deck.controller.registerUsageLimit(limit.action, {
    source: "t3-claude",
    mode: "five-hour",
    topWindow: "five-hour",
    bottomWindow: "weekly-fable",
    showRemaining: true,
    overviewLayout: "bars",
  });
  await settle();
  const limitImage = limit.images.at(-1)!;
  assert.match(limitImage, /data-usage-remaining="81"/);
  assert.match(limitImage, />81<\/text>/);

  const overview = fakeKey("remaining-overview");
  deck.controller.registerUsageOverview(overview.action, {
    source: "t3-claude",
    mode: "auto",
    topWindow: "five-hour",
    bottomWindow: "weekly-fable",
    showRemaining: true,
    overviewLayout: "bars",
  });
  await settle();
  const overviewImage = overview.images.at(-1)!;
  assert.match(overviewImage, /data-usage-window="5H"[\s\S]*>81%<\/text>/);
  assert.match(overviewImage, /data-usage-window="FBL"[\s\S]*>66%<\/text>/);

  deck.controller.updateUsageLimitSettings(limit.action, {
    source: "t3-claude",
    mode: "five-hour",
    topWindow: "five-hour",
    bottomWindow: "weekly-fable",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await settle();
  assert.match(limit.images.at(-1)!, /data-usage-used="19"/);
});

test("usage overview renders the two chosen T3 bar windows in order and applies bar changes", async () => {
  const deck = createDeck();
  deck.t3Usage.snapshots = {
    "t3-claude": t3UsageSnapshot([
      {
        id: "five_hour",
        kind: "five-hour",
        usedPercent: 12,
        remainingPercent: 88,
        windowDurationMins: 300,
        resetsAt: null,
      },
      {
        id: "seven_day_fable",
        kind: "weekly-fable",
        usedPercent: 34,
        remainingPercent: 66,
        windowDurationMins: 10_080,
        resetsAt: null,
      },
    ]),
  };
  deck.t3Usage.health = { state: "ready", changedAt: 1 };
  const key = fakeKey("t3-overview");
  deck.controller.registerUsageOverview(key.action, {
    source: "t3-claude",
    mode: "auto",
    topWindow: "weekly-fable",
    bottomWindow: "five-hour",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await settle();

  const image = key.images.at(-1)!;
  assert.match(image, /data-usage-window="FBL"[\s\S]*>34%<\/text>/);
  assert.match(image, /data-usage-window="5H"[\s\S]*>12%<\/text>/);
  assert.ok(image.indexOf('data-usage-window="FBL"') < image.indexOf('data-usage-window="5H"'));

  deck.controller.updateUsageOverviewSettings(key.action, {
    source: "t3-claude",
    mode: "auto",
    topWindow: "five-hour",
    bottomWindow: "weekly-fable",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await settle();
  const swapped = key.images.at(-1)!;
  assert.ok(swapped.indexOf('data-usage-window="5H"') < swapped.indexOf('data-usage-window="FBL"'));
});

test("usage overview renders the layout saved on the key and follows layout changes", async () => {
  const deck = createDeck();
  deck.t3Usage.snapshots = {
    "t3-claude": t3UsageSnapshot([
      {
        id: "five_hour",
        kind: "five-hour",
        usedPercent: 12,
        remainingPercent: 88,
        windowDurationMins: 300,
        resetsAt: null,
      },
      {
        id: "seven_day_fable",
        kind: "weekly-fable",
        usedPercent: 34,
        remainingPercent: 66,
        windowDurationMins: 10_080,
        resetsAt: null,
      },
    ]),
  };
  deck.t3Usage.health = { state: "ready", changedAt: 1 };
  const key = fakeKey("layout-overview");
  deck.controller.registerUsageOverview(key.action, {
    source: "t3-claude",
    mode: "auto",
    topWindow: "five-hour",
    bottomWindow: "weekly-fable",
    showRemaining: false,
    overviewLayout: "rings",
  });
  await settle();
  assert.match(key.images.at(-1)!, /data-usage-window="5H"[\s\S]*<circle cx="40" cy="70" r="24"/);
  assert.match(key.images.at(-1)!, /data-usage-window="FBL"[\s\S]*<circle cx="104" cy="70" r="24"/);

  deck.controller.updateUsageOverviewSettings(key.action, {
    source: "t3-claude",
    mode: "auto",
    topWindow: "five-hour",
    bottomWindow: "weekly-fable",
    showRemaining: false,
    overviewLayout: "split",
  });
  await settle();
  assert.match(key.images.at(-1)!, /data-usage-window="5H"[\s\S]*M30\.23 65\.61A42 42 0 0 1/);
  assert.match(key.images.at(-1)!, /data-usage-window="FBL"[\s\S]*M113\.77 74\.39A42 42 0 0 1/);

  deck.controller.updateUsageOverviewSettings(key.action, {
    source: "t3-claude",
    mode: "auto",
    topWindow: "five-hour",
    bottomWindow: "weekly-fable",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await settle();
  assert.match(key.images.at(-1)!, /<text x="24" y="44" fill=/);
});

test("usage limit settings apply without re-registration", async () => {
  const deck = createDeck();
  deck.codex.localSnapshot = {
    host,
    snapshot: {
      ...snapshot,
      usage: t3UsageSnapshot([
        {
          id: "five-hour",
          kind: "five-hour",
          usedPercent: 73,
          remainingPercent: 27,
          windowDurationMins: 300,
          resetsAt: null,
        },
      ]),
    },
    observedAt: Date.now(),
  };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  deck.t3Usage.snapshots = { "t3-opencode": t3UsageSnapshot(monthlyNine) };
  deck.t3Usage.health = { state: "ready", changedAt: 1 };
  const key = fakeKey("settings-change");
  deck.controller.registerUsageLimit(key.action, {
    source: "codex-auto",
    mode: "five-hour",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await settle();
  assert.match(key.images.at(-1)!, /data-usage-used="73"/);

  deck.controller.updateUsageLimitSettings(key.action, {
    source: "t3-opencode",
    mode: "monthly",
    topWindow: "five-hour",
    bottomWindow: "monthly",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await settle();
  const image = key.images.at(-1)!;
  assert.match(image, /data-usage-used="9"/);
  assert.match(image, />M<\/text>/);
});

test("T3 usage polls only with a T3 key and at most once every 60 seconds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const deck = createDeck();
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck);
  const codexKey = fakeKey("codex-usage-key");
  deck.controller.registerUsageLimit(codexKey.action, {
    source: "codex-auto",
    mode: "auto",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    showRemaining: false,
    overviewLayout: "bars",
  });
  context.mock.timers.tick(1_200);
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 0, "a Codex key creates no T3 usage demand");

  const key = fakeKey("t3-usage-key");
  deck.controller.registerUsageLimit(key.action, {
    source: "t3-claude",
    mode: "five-hour",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 1, "the first T3 key polls immediately");
  context.mock.timers.tick(1_200);
  await drain();
  context.mock.timers.tick(1_200);
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 1, "usage polls are throttled to one per minute");
  context.mock.timers.tick(60_000);
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 2, "the next minute polls again");
});

test("registering a T3 usage key before start polls immediately on start and renders limits", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const deck = createDeck();
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  let finishPreStartPoll!: () => void;
  const claudeSnapshot = t3UsageSnapshot([
    {
      id: "five_hour",
      kind: "five-hour",
      usedPercent: 34,
      remainingPercent: 66,
      windowDurationMins: 300,
      resetsAt: null,
    },
  ]);
  deck.t3Usage.refresh = async () => {
    deck.t3Usage.refreshCalls++;
    if (deck.t3Usage.refreshCalls === 1) {
      await new Promise<void>((resolve) => {
        finishPreStartPoll = resolve;
      });
      return;
    }
    deck.t3Usage.snapshots = { "t3-claude": claudeSnapshot };
    deck.t3Usage.health = { state: "ready", changedAt: Date.now() };
  };

  const key = fakeKey("t3-usage-pre-start");
  deck.controller.registerUsageLimit(key.action, {
    source: "t3-claude",
    mode: "five-hour",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 1, "registering before start triggers an initial poll");
  assert.doesNotMatch(key.images.at(-1)!, /data-usage-used=/, "limits are not shown before a poll finishes");

  await startDeck(context, deck);
  assert.equal(deck.t3Usage.refreshCalls, 2, "start polls immediately instead of waiting 60 seconds");
  assert.match(key.images.at(-1)!, /data-usage-used="34"/, "start renders the fresh T3 usage limits");

  finishPreStartPoll();
  await drain();
  context.mock.timers.tick(1_200);
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 2, "the started lifecycle keeps the 60-second poll throttle");
  context.mock.timers.tick(60_000);
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 3, "the started lifecycle polls again after 60 seconds");
});

test("controller stop notifies T3 usage once and a restarted lifecycle polls immediately then keeps the 60-second cadence", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const deck = createDeck();
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck);
  const key = fakeKey("t3-usage-stop");
  const settings = {
    source: "t3-claude" as const,
    mode: "five-hour" as const,
    topWindow: "five-hour" as const,
    bottomWindow: "weekly" as const,
    showRemaining: false,
    overviewLayout: "bars" as const,
  };
  deck.controller.registerUsageLimit(key.action, settings);
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 1);
  deck.controller.stop();
  assert.equal(deck.t3Usage.stopCalls, 1, "controller stop notifies T3 usage exactly once");
  deck.controller.stop();
  assert.equal(deck.t3Usage.stopCalls, 1, "repeated stop does not notify T3 usage again");
  context.mock.timers.tick(10_000);
  await deck.controller.start();
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 2, "restarting within 60 seconds polls immediately in the new lifecycle");
  context.mock.timers.tick(1_200);
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 2, "the restarted lifecycle keeps the 60-second poll throttle");
  context.mock.timers.tick(60_000);
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 3, "the restarted lifecycle polls again after 60 seconds");
});

test("a T3 usage snapshot older than five minutes stays expired across stop and start until a fresh poll succeeds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const deck = createDeck();
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  deck.t3Usage.snapshots = { "t3-opencode": t3UsageSnapshot(monthlyNine) };
  deck.t3Usage.health = { state: "ready", changedAt: 1 };
  await startDeck(context, deck);

  const key = fakeKey("t3-usage-retention-restart");
  deck.controller.registerUsageLimit(key.action, {
    source: "t3-opencode",
    mode: "monthly",
    topWindow: "five-hour",
    bottomWindow: "monthly",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await drain();
  assert.match(key.images.at(-1)!, /data-usage-used="9"/, "initial poll renders fresh limits");

  await deck.controller.stop();
  context.mock.timers.tick(300_001);

  let resolvePending!: () => void;
  let restartAttempt = 0;
  deck.t3Usage.refresh = async () => {
    deck.t3Usage.refreshCalls++;
    restartAttempt++;
    if (restartAttempt === 1) {
      await new Promise<void>((resolve) => {
        resolvePending = resolve;
      });
      throw new Error("T3 usage poll failed");
    }
    deck.t3Usage.snapshots = { "t3-opencode": t3UsageSnapshot(monthlyNine) };
    deck.t3Usage.health = { state: "ready", changedAt: Date.now() };
  };

  await deck.controller.start();
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 2, "restart polls immediately after stop");
  assert.doesNotMatch(
    key.images.at(-1)!,
    /data-usage-used=/,
    "expired snapshot stays hidden while restart poll is pending",
  );
  assert.match(key.images.at(-1)!, />—<\/text>/);

  resolvePending();
  await drain();
  await deck.controller.toggleTargetHost();
  assert.doesNotMatch(
    key.images.at(-1)!,
    /data-usage-used=/,
    "expired snapshot stays hidden when the restart poll fails",
  );
  assert.match(key.images.at(-1)!, />—<\/text>/);

  context.mock.timers.tick(60_000);
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 3, "the next poll retries after 60 seconds");
  assert.match(key.images.at(-1)!, /data-usage-used="9"/, "a fresh successful poll restores the limits");
});

test("T3 usage shows retained windows while degraded and a dash while offline", async () => {
  const deck = createDeck();
  deck.t3Usage.snapshots = { "t3-opencode": t3UsageSnapshot(monthlyNine) };
  deck.t3Usage.health = { state: "degraded", reason: "snapshot-stale", changedAt: 1 };
  const key = fakeKey("t3-degraded");
  deck.controller.registerUsageLimit(key.action, {
    source: "t3-opencode",
    mode: "monthly",
    topWindow: "five-hour",
    bottomWindow: "monthly",
    showRemaining: false,
    overviewLayout: "bars",
  });
  await settle();

  const degraded = key.images.at(-1)!;
  assert.match(degraded, /data-usage-used="9"/);
  assert.match(degraded, /#FF7A1A/, "the retained window keeps the warning color");

  deck.t3Usage.snapshots = {};
  deck.t3Usage.health = { state: "offline", changedAt: 2 };
  await deck.controller.toggleTargetHost();
  const offline = key.images.at(-1)!;
  assert.doesNotMatch(offline, /data-usage-used=/);
  assert.match(offline, />—<\/text>/);
});

test("T3 usage warns only for stale providers and clears the warning on recovery", async () => {
  const deck = createDeck();
  deck.t3Usage.snapshots = {
    "t3-codex": t3UsageSnapshot([
      {
        id: "primary",
        kind: "five-hour",
        usedPercent: 13,
        remainingPercent: 87,
        windowDurationMins: 300,
        resetsAt: null,
      },
    ]),
    "t3-claude": t3UsageSnapshot([
      {
        id: "five_hour",
        kind: "five-hour",
        usedPercent: 7,
        remainingPercent: 93,
        windowDurationMins: 300,
        resetsAt: null,
      },
    ]),
  };
  deck.t3Usage.stale = { "t3-claude": true };
  deck.t3Usage.health = { state: "ready", changedAt: 1 };
  const codexKey = fakeKey("fresh-codex");
  const claudeKey = fakeKey("stale-claude");
  const settings = {
    mode: "five-hour" as const,
    topWindow: "five-hour" as const,
    bottomWindow: "weekly" as const,
    showRemaining: false,
    overviewLayout: "bars" as const,
  };
  deck.controller.registerUsageLimit(codexKey.action, { ...settings, source: "t3-codex" });
  deck.controller.registerUsageLimit(claudeKey.action, { ...settings, source: "t3-claude" });
  await settle();

  assert.match(codexKey.images.at(-1)!, /data-usage-used="13"/);
  assert.match(codexKey.images.at(-1)!, /#21D653/, "the fresh provider keeps the normal colour");
  assert.doesNotMatch(codexKey.images.at(-1)!, /#FF7A1A/);
  assert.match(claudeKey.images.at(-1)!, /data-usage-used="7"/);
  assert.match(claudeKey.images.at(-1)!, /#FF7A1A/, "only the cached provider shows the warning colour");

  deck.t3Usage.stale = {};
  deck.t3Usage.health = { state: "ready", changedAt: 2 };
  await deck.controller.toggleTargetHost();
  await settle();
  assert.match(claudeKey.images.at(-1)!, /#21D653/, "recovery restores the normal colour");
  assert.doesNotMatch(claudeKey.images.at(-1)!, /#FF7A1A/);
});

test("a T3 usage key shown again after five minutes without polling waits for fresh limits", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const deck = createDeck();
  // The T3 server can report limits it checked long ago; only the age of our own poll expires them.
  deck.t3Usage.snapshots = { "t3-opencode": { ...t3UsageSnapshot(monthlyNine), observedAt: 400_000 } };
  deck.t3Usage.health = { state: "ready", changedAt: 1 };
  await startDeck(context, deck);
  const show = (id: string) => {
    const key = fakeKey(id);
    deck.controller.registerUsageLimit(key.action, {
      source: "t3-opencode",
      mode: "monthly",
      topWindow: "five-hour",
      bottomWindow: "monthly",
      showRemaining: false,
      overviewLayout: "bars",
    });
    return key;
  };
  const first = show("t3-first");
  await drain();
  assert.match(first.images.at(-1)!, /data-usage-used="9"/);
  deck.controller.unregisterUsageLimit(first.action);

  context.mock.timers.tick(300_001);
  await drain();
  assert.equal(deck.t3Usage.refreshCalls, 1, "a hidden key creates no polls");
  let answer!: () => void;
  deck.t3Usage.refreshGate = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const returned = show("t3-returned");
  await drain();
  assert.doesNotMatch(returned.images.at(-1)!, /data-usage-used=/, "limits of unknown age are not shown as current");
  assert.match(returned.images.at(-1)!, />—<\/text>/);

  answer();
  await drain();
  assert.match(returned.images.at(-1)!, /data-usage-used="9"/, "the finished poll restores the limits");
});

function forbidBridgeCalls(): CodexStub["microBridge"] {
  return new Proxy({} as CodexStub["microBridge"], {
    get(_target, property) {
      assert.fail(`unexpected microBridge.${String(property)} access during read-only usage press`);
    },
  });
}

test("usage key presses send no commands and spend no reset credits", async () => {
  const deck = createDeck();
  deck.codex.microBridge = forbidBridgeCalls();
  const limit = new UsageLimit(deck.controller);
  const overview = new UsageOverview(deck.controller);
  const reset = new RateLimitReset(deck.controller);
  const key = fakeKey("usage-press", { onAlert: () => assert.fail("a usage press must not alert") });

  await limit.onKeyDown?.(key.event);
  await limit.onKeyUp?.(key.event);
  await overview.onKeyDown?.(key.event);
  await overview.onKeyUp?.(key.event);
  await reset.onKeyDown?.(key.event);
  await reset.onKeyUp?.(key.event);

  assert.equal(key.alerts(), 0);
});

type BridgeInternals = {
  lastSnapshot?: typeof snapshot;
  refresh: () => Promise<typeof snapshot>;
  dispatch: (type: string, payload: { event: { act: number } }) => Promise<void>;
  ensureThreadActivated: () => Promise<void>;
};

for (const outcome of ["release", "disappear", "error", "dispatch-error", "activation-error"] as const) {
  test(`delayed native Agent refresh preserves captured phases on ${outcome}`, async (context) => {
    const deck = createDeck();
    // The real bridge owns the refresh/dispatch phases under test; its renderer transport has no public seam.
    const bridge = new CodexMicroRendererBridge(() => {});
    const internals = bridge as unknown as BridgeInternals;
    deck.codex.microBridge = bridge;
    deck.codex.localSnapshot = { host, snapshot, observedAt: 1_000 };
    deck.codex.localHealth = { state: "ready", changedAt: 1 };
    await startDeck(context, deck);
    let finish!: () => void;
    const delayed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    internals.lastSnapshot = snapshot;
    internals.refresh = async () => {
      await delayed;
      if (outcome === "error") throw new Error("fixture refresh failed");
      return snapshot;
    };
    const phases: number[] = [];
    internals.dispatch = async (_type, payload) => {
      phases.push(payload.event.act);
      if (outcome === "dispatch-error" && payload.event.act === 1) throw new Error("fixture dispatch failed");
    };
    internals.ensureThreadActivated = async () => {
      if (outcome === "activation-error") throw new Error("fixture activation failed");
    };
    const down = deck.controller.sendAgent(0, 1, { id: "slow" });
    const up = deck.controller.sendAgent(0, 0, { id: "slow" });
    await settle();
    assert.deepEqual(phases, []);
    if (outcome === "disappear") deck.controller.unregisterAgent({ id: "slow" });
    finish();
    if (outcome === "error" || outcome === "dispatch-error" || outcome === "activation-error") {
      const expectedError =
        outcome === "error"
          ? /fixture refresh failed/
          : outcome === "dispatch-error"
            ? /fixture dispatch failed/
            : /fixture activation failed/;
      await assert.rejects(down, expectedError);
      await up;
    } else await Promise.all([down, up]);
    assert.deepEqual(
      phases,
      outcome === "release" || outcome === "disappear" || outcome === "dispatch-error" || outcome === "activation-error"
        ? [1, 0]
        : [],
    );
  });
}

for (const [name, createAction, input] of [
  ["Micro", (controller: DeckController) => new Fast(controller), "ACT06"],
  ["Joystick", (controller: DeckController) => new Plan(controller), "up"],
  ["Encoder", (controller: DeckController) => new Reasoning(controller), "ENC"],
] as const) {
  const bridgeMethod = { Micro: "sendAction", Joystick: "sendJoystick", Encoder: "sendEncoder" } as const;

  for (const outcome of ["accepted", "rejected"] as const) {
    test(`a ${name} release waits for its delayed press that is ${outcome}`, async (context) => {
      const deck = createDeck();
      const gate = defer();
      const phases: unknown[] = [];
      context.mock.method(deck.codex.microBridge, bridgeMethod[name], async (...args: unknown[]) => {
        phases.push(args.at(-1));
        if (args.at(-1) !== 1) return;
        await gate.promise;
        if (outcome === "rejected") throw new Error("fixture press failed");
      });
      const key = fakeKey(`${name}-delayed`);
      const action = createAction(deck.controller);
      const down = action.onKeyDown(key.event);
      const up = action.onKeyUp(key.event);
      await drain();
      assert.deepEqual(phases, [1], "the release is held back while the press is pending");
      gate.resolve();
      await Promise.all([down, up]);
      assert.deepEqual(phases, [1, 0]);
      assert.equal(key.alerts(), outcome === "rejected" ? 1 : 0);
    });
  }

  test(`a held ${name} key that disappears is released once`, async () => {
    const deck = createDeck();
    const key = fakeKey(`${name}-held`, { onAlert: () => assert.fail("unexpected alert") });
    const action = createAction(deck.controller);
    action.onWillAppear(key.event);
    await action.onKeyDown(key.event);
    action.onWillDisappear(key.event);
    await drain();
    const pressAndRelease = [
      [input, 1],
      [input, 0],
    ];
    assert.deepEqual(deck.codex.sends, pressAndRelease, "disappearance itself releases the key");
    await action.onKeyUp(key.event);
    assert.deepEqual(deck.codex.sends, pressAndRelease, "a late key-up sends no second release");
    action.onWillAppear(key.event);
    action.onWillDisappear(key.event);
    await drain();
    assert.equal(deck.codex.sends.length, 2, "a key that is not held sends nothing when it disappears");
  });
}

const inputKinds = [
  {
    name: "Micro",
    bridge: "sendAction",
    send: (deck: Deck, act: 0 | 1) => deck.controller.sendMicroAction("ACT06", act),
  },
  {
    name: "Joystick",
    bridge: "sendJoystick",
    send: (deck: Deck, act: 0 | 1) => deck.controller.sendJoystick("up", act),
  },
  {
    name: "Encoder",
    bridge: "sendEncoder",
    send: (deck: Deck, act: 0 | 1) => deck.controller.sendEncoder(act),
  },
] as const;

for (const input of inputKinds) {
  test(`a stale dropped ${input.name} press suppresses its matching release without leaking`, async (context) => {
    const deck = createDeck();
    const gate = defer();
    const phases: number[] = [];
    let held = false;
    context.after(() => gate.resolve());
    context.mock.method(deck.codex.microBridge, input.bridge, async (...args: unknown[]) => {
      const act = Number(args.at(-1));
      phases.push(act);
      if (!held && act === 1) {
        held = true;
        await gate.promise;
      }
    });
    context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const press = () => input.send(deck, 1);
    const release = () => input.send(deck, 0);

    const firstDown = press();
    const firstUp = release();
    await drain();
    assert.deepEqual(phases, [1]);

    const staleDown = press();
    context.mock.timers.tick(2_001);
    gate.resolve();
    await Promise.all([firstDown, firstUp, staleDown]);
    await drain();
    assert.deepEqual(phases, [1, 0]);
    await release();
    await drain();
    assert.deepEqual(phases, [1, 0], "the release matching the dropped press is suppressed");

    const freshDown = press();
    const freshUp = release();
    await Promise.all([freshDown, freshUp]);
    await drain();
    assert.deepEqual(phases, [1, 0, 1, 0], "a later accepted press clears the dropped marker");
  });
}

test("stopping the controller drops a queued release", async (context) => {
  const deck = createDeck();
  await startDeck(context, deck);
  const gate = defer();
  const phases: number[] = [];
  deck.codex.microBridge.sendAction = async (_slot, act) => {
    phases.push(act);
    await gate.promise;
  };
  const down = deck.controller.sendMicroAction("ACT06", 1);
  const up = deck.controller.sendMicroAction("ACT06", 0);
  deck.controller.stop();
  gate.resolve();
  await Promise.all([down, up]);
  assert.deepEqual(phases, [1]);
});

test("a quick reasoning tap reports a late failure only while its key is still visible", async () => {
  for (const outcome of ["release", "disappearance", "release then disappearance", "release then stop"] as const) {
    const deck = createDeck();
    const gate = defer();
    deck.codex.microBridge.adjustReasoning = async () => {
      await gate.promise;
      throw new Error("fixture adjustment failed");
    };
    const action = new ReasoningUp(deck.controller);
    const key = fakeKey(`reasoning-${outcome}`);
    const down = action.onKeyDown(key.event);
    if (outcome.startsWith("release")) action.onKeyUp(key.event);
    if (outcome.endsWith("disappearance")) action.onWillDisappear(key.event);
    if (outcome.endsWith("stop")) await deck.controller.stop();
    gate.resolve();
    await down;
    assert.equal(key.alerts(), outcome === "release" ? 1 : 0, outcome);
  }
});

test("reasoning holds isolate button contexts and discard late generations", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const deck = createDeck();
  const calls: string[] = [];
  let resolveOld!: () => void;
  let first = true;
  deck.codex.microBridge.adjustReasoning = async () => {
    calls.push("adjust");
    if (first) {
      first = false;
      await new Promise<void>((resolve) => {
        resolveOld = resolve;
      });
    }
  };
  const action = new ReasoningUp(deck.controller);
  const event = (id: string) => ({ action: { id, showAlert: async () => assert.fail("unexpected alert") } });
  const old = action.onKeyDown(event("A") as never);
  await action.onKeyDown(event("B") as never);
  assert.equal(calls.length, 2, "another button must act while A is awaiting");
  action.onKeyUp(event("B") as never);
  action.onKeyUp(event("A") as never);
  await action.onKeyDown(event("A") as never);
  resolveOld();
  await old;
  context.mock.timers.tick(499);
  assert.equal(calls.length, 3);
  context.mock.timers.tick(1);
  await settle();
  assert.equal(calls.length, 4, "both contexts run and only the current A repeats after 500 ms");
  context.mock.timers.tick(299);
  assert.equal(calls.length, 4);
  context.mock.timers.tick(1);
  await settle();
  assert.equal(calls.length, 5, "subsequent repeats wait 300 ms");
  action.onWillDisappear(event("A") as never);
  context.mock.timers.tick(1_000);
  assert.equal(calls.length, 5);
});

test("reasoning holds contain direct and first timed repeat failures when alerts are rejected", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [stage, rejectAlert] of [
    ["direct", false],
    ["direct-alert", true],
    ["timed", false],
    ["timed-alert", true],
  ] as const) {
    const deck = createDeck();
    let calls = 0;
    deck.codex.microBridge.adjustReasoning = async () => {
      calls++;
      if (stage.startsWith("direct") || calls === 2) throw new Error("Reasoning command failed");
    };
    const action = new ReasoningUp(deck.controller);
    let alerts = 0;
    const event = {
      action: {
        id: stage,
        showAlert: async () => {
          alerts++;
          if (rejectAlert) throw new Error("Alert delivery failed");
        },
      },
    };
    await action.onKeyDown(event as never);
    if (stage.startsWith("timed")) {
      context.mock.timers.tick(500);
      await settle();
    }
    assert.equal(calls, stage.startsWith("timed") ? 2 : 1, `${stage} fails at the expected step`);
    assert.equal(alerts, 1, `${stage} requests one failure alert`);
    context.mock.timers.tick(1_000);
    await settle();
    assert.equal(calls, stage.startsWith("timed") ? 2 : 1, `${stage} schedules no repeat after failure`);
    assert.equal(alerts, 1, `${stage} does not alert again`);
    action.onKeyUp(event as never);
  }
});

test("stopping the controller cancels reasoning holds during the first adjustment and between repeats", async (context) => {
  const deck = createDeck();
  await startDeck(context, deck, { mockTimers: true });
  const calls: string[] = [];
  let alerts = 0;
  let gated = true;
  const gates: Array<(error?: Error) => void> = [];
  deck.codex.microBridge.adjustReasoning = async (direction) => {
    calls.push(direction);
    if (gated) {
      await new Promise<void>((resolve, reject) => {
        gates.push((error) => (error ? reject(error) : resolve()));
      });
    }
  };
  const action = new ReasoningUp(deck.controller);
  const event = (id: string) => ({
    action: {
      id,
      showAlert: async () => {
        alerts++;
      },
    },
  });

  const first = action.onKeyDown(event("A") as never);
  const failing = action.onKeyDown(event("B") as never);
  await settle();
  assert.equal(calls.length, 2, "each key holds an independent pending first adjustment");
  deck.controller.stop();
  gates[0]!();
  gates[1]!(new Error("fixture adjustment failed after stop"));
  await Promise.all([first, failing]);
  context.mock.timers.tick(1_000);
  await drain();
  assert.equal(calls.length, 2, "a pending first adjustment schedules no repeat after stop");
  assert.equal(alerts, 0, "a reply after stop does not alert");

  gated = false;
  await deck.controller.start();
  await drain();
  await action.onKeyDown(event("C") as never);
  assert.equal(calls.length, 3);
  context.mock.timers.tick(499);
  await settle();
  assert.equal(calls.length, 3);
  context.mock.timers.tick(1);
  await settle();
  assert.equal(calls.length, 4, "the first repeat still waits 500 ms");
  deck.controller.stop();
  context.mock.timers.tick(1_000);
  await drain();
  assert.equal(calls.length, 4, "stop clears a timer scheduled between repeats");
  assert.equal(alerts, 0);

  await deck.controller.start();
  await drain();
  await action.onKeyDown(event("C") as never);
  assert.equal(calls.length, 5, "a fresh hold works after restart");
  context.mock.timers.tick(499);
  await settle();
  assert.equal(calls.length, 5);
  context.mock.timers.tick(1);
  await settle();
  assert.equal(calls.length, 6, "the fresh hold repeats after 500 ms");
  context.mock.timers.tick(299);
  await settle();
  assert.equal(calls.length, 6);
  context.mock.timers.tick(1);
  await settle();
  assert.equal(calls.length, 7, "subsequent repeats wait 300 ms");
  action.onKeyUp(event("C") as never);
  context.mock.timers.tick(1_000);
  await settle();
  assert.equal(calls.length, 7);
});

test("legacy reset key never spends credits on short, long, or disappearing presses", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const deck = createDeck();
  deck.codex.microBridge = forbidBridgeCalls();
  const usage = { windows: [], observedAt: Date.now(), resetCreditsAvailable: 1, resetCreditsApplicable: 1 };
  deck.codex.localSnapshot = { host, snapshot: { ...snapshot, usage }, observedAt: Date.now() };
  const key = fakeKey("reset-key", { onAlert: () => assert.fail("a reset press must not alert") });
  const action = new RateLimitReset(deck.controller);
  action.onWillAppear(key.event);
  action.onKeyDown?.(key.event);
  context.mock.timers.tick(1_199);
  await action.onKeyUp?.(key.event);
  action.onKeyDown?.(key.event);
  context.mock.timers.tick(1_200);
  action.onWillDisappear(key.event);
  await action.onKeyUp?.(key.event);
  action.onWillAppear(key.event);
  for (const [available, applicable] of [
    [0, 1],
    [1, 0],
    [1, 1],
  ] as const) {
    usage.resetCreditsAvailable = available;
    usage.resetCreditsApplicable = applicable;
    action.onKeyDown?.(key.event);
    context.mock.timers.tick(1_200);
    await action.onKeyUp?.(key.event);
  }
  assert.equal(key.alerts(), 0);
});

test("a RateLimitReset key renders on appear and stops receiving updates after disappear", async () => {
  const deck = createDeck();
  const usage = { windows: [], observedAt: Date.now(), resetCreditsAvailable: 1, resetCreditsApplicable: 1 };
  deck.codex.localSnapshot = { host, snapshot: { ...snapshot, usage }, observedAt: Date.now() };
  const key = fakeKey("reset-wiring");
  const action = new RateLimitReset(deck.controller);

  action.onWillAppear(key.event);
  await deck.controller.toggleTargetHost();
  assert.match(key.images.at(-1)!, /data-reset-credits="1"/);

  action.onWillDisappear(key.event);
  const rendered = key.images.length;
  usage.resetCreditsAvailable = 2;
  usage.resetCreditsApplicable = 2;
  deck.codex.localSnapshot = { host, snapshot: { ...snapshot, usage }, observedAt: Date.now() };
  await deck.controller.toggleTargetHost();
  assert.equal(key.images.length, rendered, "a disappeared reset key stops receiving updates");
});

test("an empty Agent press queued behind a prior pair captures its no-op before settings change", async (context) => {
  const original = createMicroSnapshot();
  original.slots.forEach((slot) => {
    slot.status = "idle";
    slot.selected = false;
  });
  original.slots[0]!.status = "working";
  const idle = structuredClone(original);
  idle.slots[0]!.status = "idle";
  const later = structuredClone(idle);
  later.slots[1]!.status = "working";
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: original, observedAt: 1_000 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { settings: { activeQueueEnabled: true }, mockTimers: true });
  let finish!: () => void;
  const delayed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const phases: unknown[][] = [];
  deck.codex.microBridge.sendAgent = async (...args) => {
    if (args[1] === 1) await delayed;
    phases.push(args.slice(0, 3));
  };

  const down = deck.controller.sendAgent(0, 1, { id: "queued" });
  const up = deck.controller.sendAgent(0, 0, { id: "queued" });
  deck.codex.localSnapshot = { host, snapshot: idle, observedAt: 1_500 };
  await poll(context, deck);
  const emptyDown = deck.controller.sendAgent(0, 1, { id: "queued" });
  deck.codex.localSnapshot = { host, snapshot: later, observedAt: 2_000 };
  deck.controller.setAgentDisplaySettings({ activeQueueEnabled: false });
  await settle();
  const emptyUp = deck.controller.sendAgent(0, 0, { id: "queued" });
  finish();
  await Promise.all([down, up, emptyDown, emptyUp]);
  assert.deepEqual(phases, [
    [0, 1, original.slots[0]!.threadKey],
    [0, 0, original.slots[0]!.threadKey],
  ]);
});

test("duplicate Agent downs keep the first assignment until release and capture the next task on a new down", async (context) => {
  const original = createMicroSnapshot();
  const replacement = structuredClone(original);
  const firstKey = original.slots[0]!.threadKey!;
  const nextKey = "thread-replacement";
  replacement.slots[0]!.threadKey = nextKey;
  replacement.slots[0]!.title = "Replacement";
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: original, observedAt: 1_000 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { mockTimers: true });

  await deck.controller.sendAgent(0, 1, { id: "held-key" });
  deck.codex.localSnapshot = { host, snapshot: replacement, observedAt: 2_000 };
  await poll(context, deck);

  await deck.controller.sendAgent(0, 1, { id: "held-key" });
  await deck.controller.sendAgent(0, 0, { id: "held-key" });
  assert.deepEqual(deck.codex.sends, [
    [0, 1, firstKey],
    [0, 0, firstKey],
  ]);

  await deck.controller.sendAgent(0, 1, { id: "held-key" });
  await deck.controller.sendAgent(0, 0, { id: "held-key" });
  assert.deepEqual(deck.codex.sends, [
    [0, 1, firstKey],
    [0, 0, firstKey],
    [0, 1, nextKey],
    [0, 0, nextKey],
  ]);
});

test("a repeated Agent down after a failed activation keeps the dispatched task until its release", async (context) => {
  const original = createMicroSnapshot();
  const replacement = structuredClone(original);
  const firstKey = original.slots[0]!.threadKey!;
  const nextKey = "thread-replacement";
  replacement.slots[0]!.threadKey = nextKey;
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: original, observedAt: 1_000 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  deck.codex.microBridge.sendAgent = async (...args) => {
    deck.codex.sends.push(args.slice(0, 3));
    if (args[1] === 1 && args[2] === firstKey) throw new Error("fixture activation failed");
  };
  await startDeck(context, deck, { mockTimers: true });

  await assert.rejects(deck.controller.sendAgent(0, 1, { id: "held-key" }), /fixture activation failed/);
  deck.codex.localSnapshot = { host, snapshot: replacement, observedAt: 2_000 };
  await poll(context, deck);
  await assert.rejects(deck.controller.sendAgent(0, 1, { id: "held-key" }), /fixture activation failed/);
  await deck.controller.sendAgent(0, 0, { id: "held-key" });
  const firstPair = [
    [0, 1, firstKey],
    [0, 0, firstKey],
  ];
  assert.deepEqual(deck.codex.sends, firstPair);

  await deck.controller.sendAgent(0, 1, { id: "held-key" });
  assert.deepEqual(deck.codex.sends, [...firstPair, [0, 1, nextKey]], "a down after the release takes the new task");
});

test("a delayed Agent down coalesces its duplicate and queues the next pair after its release", async (context) => {
  const original = createMicroSnapshot();
  const replacement = structuredClone(original);
  const firstKey = original.slots[0]!.threadKey!;
  const nextKey = "thread-replacement";
  replacement.slots[0]!.threadKey = nextKey;
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: original, observedAt: 1_000 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  const gate = defer();
  const phases: unknown[][] = [];
  let gated = false;
  deck.codex.microBridge.sendAgent = async (...args) => {
    if (!gated && args[1] === 1) {
      gated = true;
      await gate.promise;
    }
    phases.push(args.slice(0, 3));
  };
  await startDeck(context, deck, { mockTimers: true });

  const firstDown = deck.controller.sendAgent(0, 1, { id: "slow-held" });
  await settle();
  deck.codex.localSnapshot = { host, snapshot: replacement, observedAt: 2_000 };
  await poll(context, deck);
  const duplicateDown = deck.controller.sendAgent(0, 1, { id: "slow-held" });
  const firstUp = deck.controller.sendAgent(0, 0, { id: "slow-held" });
  const nextDown = deck.controller.sendAgent(0, 1, { id: "slow-held" });
  const nextUp = deck.controller.sendAgent(0, 0, { id: "slow-held" });
  await drain();
  assert.deepEqual(phases, [], "the queued pair waits for the delayed press-down");

  gate.resolve();
  await Promise.all([firstDown, duplicateDown, firstUp, nextDown, nextUp]);
  assert.deepEqual(phases, [
    [0, 1, firstKey],
    [0, 0, firstKey],
    [0, 1, nextKey],
    [0, 0, nextKey],
  ]);
});

test("Agent press contexts coalesce independently while another context is delayed", async (context) => {
  const original = createMicroSnapshot();
  const replacement = structuredClone(original);
  const firstKey = original.slots[0]!.threadKey!;
  const nextKey = "thread-replacement";
  replacement.slots[0]!.threadKey = nextKey;
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: original, observedAt: 1_000 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  const gate = defer();
  const phases: unknown[][] = [];
  let gated = false;
  deck.codex.microBridge.sendAgent = async (...args) => {
    if (!gated && args[1] === 1) {
      gated = true;
      await gate.promise;
    }
    phases.push(args.slice(0, 3));
  };
  await startDeck(context, deck, { mockTimers: true });

  const firstDown = deck.controller.sendAgent(0, 1, { id: "slow-context" });
  await settle();
  deck.codex.localSnapshot = { host, snapshot: replacement, observedAt: 2_000 };
  await poll(context, deck);
  const duplicateDown = deck.controller.sendAgent(0, 1, { id: "slow-context" });
  await deck.controller.sendAgent(0, 1, { id: "other-context" });
  await deck.controller.sendAgent(0, 1, { id: "other-context" });
  await deck.controller.sendAgent(0, 0, { id: "other-context" });
  const firstUp = deck.controller.sendAgent(0, 0, { id: "slow-context" });
  await drain();
  assert.deepEqual(phases, [
    [0, 1, nextKey],
    [0, 0, nextKey],
  ]);

  gate.resolve();
  await Promise.all([firstDown, duplicateDown, firstUp]);
  assert.deepEqual(phases, [
    [0, 1, nextKey],
    [0, 0, nextKey],
    [0, 1, firstKey],
    [0, 0, firstKey],
  ]);
});

test("duplicate downs on an empty active queue position stay a no-op until release", async (context) => {
  const empty = createMicroSnapshot();
  for (const slot of empty.slots) {
    slot.status = "idle";
    slot.selected = false;
  }
  const filled = structuredClone(empty);
  filled.slots[0]!.status = "working";
  filled.slots[0]!.title = "Filled";
  const filledKey = filled.slots[0]!.threadKey!;
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: empty, observedAt: 1_000 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { settings: { activeQueueEnabled: true }, mockTimers: true });

  await deck.controller.sendAgent(0, 1, { id: "empty-held" });
  deck.codex.localSnapshot = { host, snapshot: filled, observedAt: 2_000 };
  await poll(context, deck);
  await deck.controller.sendAgent(0, 1, { id: "empty-held" });
  await deck.controller.sendAgent(0, 0, { id: "empty-held" });
  assert.deepEqual(deck.codex.sends, []);

  await deck.controller.sendAgent(0, 1, { id: "empty-held" });
  await deck.controller.sendAgent(0, 0, { id: "empty-held" });
  assert.deepEqual(deck.codex.sends, [
    [0, 1, filledKey],
    [0, 0, filledKey],
  ]);
});

test("releasing an unassigned Codex slot skips bridge release and refresh", async (context) => {
  const unassigned = createMicroSnapshot();
  unassigned.slots[0] = { id: 0, threadKey: null, title: null, status: "off", selected: false };
  const assigned = createMicroSnapshot();
  assigned.slots[0] = { id: 0, threadKey: "thread-assigned", title: "Assigned", status: "idle", selected: false };
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: unassigned, observedAt: 1_000 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { settings: { activeQueueEnabled: false }, mockTimers: true });

  const key = fakeKey("unassigned-codex");
  deck.controller.registerAgent(0, key.action);
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Not assigned");

  const refreshesBefore = deck.codex.refreshes;
  const down = deck.controller.sendAgent(0, 1, key.action);
  const up = deck.controller.sendAgent(0, 0, key.action);
  await assert.rejects(down, /The selected Codex task has no stable thread identity\./);
  await up;
  await drain();

  assert.deepEqual(deck.codex.sends, []);
  assert.equal(deck.codex.refreshes, refreshesBefore);

  await assert.rejects(
    deck.controller.sendAgent(0, 1, key.action),
    /The selected Codex task has no stable thread identity\./,
  );
  await deck.controller.sendAgent(0, 0, key.action);
  await drain();

  assert.deepEqual(deck.codex.sends, []);
  assert.equal(deck.codex.refreshes, refreshesBefore);

  deck.codex.localSnapshot = { host, snapshot: assigned, observedAt: 2_000 };
  await poll(context, deck);
  assert.equal(keyLabel(key.images.at(-1)), "Assigned");

  const refreshesBeforeAssigned = deck.codex.refreshes;
  await deck.controller.sendAgent(0, 1, key.action);
  await deck.controller.sendAgent(0, 0, key.action);
  await drain();

  assert.deepEqual(deck.codex.sends, [
    [0, 1, "thread-assigned"],
    [0, 0, "thread-assigned"],
  ]);
  assert.equal(deck.codex.refreshes, refreshesBeforeAssigned + 1);
});

function idleMicroSnapshot() {
  const input = createMicroSnapshot();
  for (const slot of input.slots) {
    slot.status = "idle";
    slot.selected = false;
  }
  return input;
}

test("Agent input routes to the last successfully displayed assignment while the next write is held", async (context) => {
  const deck = createDeck();
  const task = (title: string, threadKey: string) => {
    const input = createMicroSnapshot();
    for (const slot of input.slots) {
      slot.status = "idle";
      slot.selected = false;
    }
    input.slots[0]!.title = title;
    input.slots[0]!.threadKey = threadKey;
    return input;
  };
  deck.codex.localSnapshot = { host, snapshot: task("Task A", "thread-a"), observedAt: 1 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { settings: { taskSource: "Codex" }, mockTimers: true });
  const key = fakeKey("displayed-route");
  const gate = defer();
  const nextWrite = defer();
  let writes = 0;
  context.mock.method(key.action, "setImage", async (image: string) => {
    if (++writes === 2) {
      nextWrite.resolve();
      await gate.promise;
    }
    key.images.push(decodeURIComponent(image));
  });
  context.after(() => gate.resolve());
  deck.controller.registerAgent(0, key.action);
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Task A");

  deck.codex.localSnapshot = { host, snapshot: task("Task B", "thread-b"), observedAt: 2 };
  await poll(context, deck);
  await nextWrite.promise;
  await deck.controller.sendAgent(0, 1, key.action);
  gate.resolve();
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Task B");
  await deck.controller.sendAgent(0, 0, key.action);
  await deck.controller.sendAgent(0, 1, key.action);
  await deck.controller.sendAgent(0, 0, key.action);

  assert.deepEqual(deck.codex.sends, [
    [0, 1, "thread-a"],
    [0, 0, "thread-a"],
    [0, 1, "thread-b"],
    [0, 0, "thread-b"],
  ]);
});

test("a rejected display write keeps input on the last successfully displayed assignment", async (context) => {
  const deck = createDeck();
  const task = (title: string, threadKey: string) => {
    const input = createMicroSnapshot();
    for (const slot of input.slots) {
      slot.status = "idle";
      slot.selected = false;
    }
    input.slots[0]!.title = title;
    input.slots[0]!.threadKey = threadKey;
    return input;
  };
  deck.codex.localSnapshot = { host, snapshot: task("Task A", "thread-a"), observedAt: 1 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { settings: { taskSource: "Codex" }, mockTimers: true });
  const key = fakeKey("rejected-route");
  const nextWrite = defer();
  let rejectWrite!: (error: Error) => void;
  const gate = new Promise<void>((_, reject) => {
    rejectWrite = reject;
  });
  let writes = 0;
  context.mock.method(key.action, "setImage", async (image: string) => {
    if (++writes >= 2) {
      nextWrite.resolve();
      await gate;
    }
    key.images.push(decodeURIComponent(image));
  });
  deck.controller.registerAgent(0, key.action);
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Task A");

  deck.codex.localSnapshot = { host, snapshot: task("Task B", "thread-b"), observedAt: 2 };
  await poll(context, deck);
  await nextWrite.promise;
  await deck.controller.sendAgent(0, 1, key.action);
  rejectWrite(new Error("image write rejected"));
  await drain();
  await deck.controller.sendAgent(0, 0, key.action);
  await deck.controller.sendAgent(0, 1, key.action);
  await deck.controller.sendAgent(0, 0, key.action);

  assert.equal(key.images.length, 1, "the rejected image is never displayed");
  assert.deepEqual(deck.codex.sends, [
    [0, 1, "thread-a"],
    [0, 0, "thread-a"],
    [0, 1, "thread-a"],
    [0, 0, "thread-a"],
  ]);
});

test("an identical rendered image commits the displayed route without another SDK write", async (context) => {
  const deck = createDeck();
  const task = (title: string, threadKey: string) => {
    const input = createMicroSnapshot();
    for (const slot of input.slots) {
      slot.status = "idle";
      slot.selected = false;
    }
    input.slots[0]!.title = title;
    input.slots[0]!.threadKey = threadKey;
    return input;
  };
  deck.codex.localSnapshot = { host, snapshot: task("Task A", "thread-a"), observedAt: 1 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { settings: { taskSource: "Codex" }, mockTimers: true });
  const key = fakeKey("identical-route");
  deck.controller.registerAgent(0, key.action);
  await drain();
  assert.equal(key.images.length, 1);
  assert.equal(keyLabel(key.images[0]), "Task A");

  deck.codex.localSnapshot = { host, snapshot: task("Task A", "thread-b"), observedAt: 2 };
  await poll(context, deck);
  assert.equal(key.images.length, 1, "the unchanged picture is not sent again");
  await deck.controller.sendAgent(0, 1, key.action);
  await deck.controller.sendAgent(0, 0, key.action);

  assert.deepEqual(deck.codex.sends, [
    [0, 1, "thread-b"],
    [0, 0, "thread-b"],
  ]);
});

test("a blank active-queue slot keeps the prior displayed assignment until delivered, then clears input", async (context) => {
  const deck = createDeck();
  const first = idleMicroSnapshot();
  first.slots[0]!.status = "unread";
  first.slots[0]!.title = "Task A";
  first.slots[0]!.threadKey = "thread-a";
  deck.codex.localSnapshot = { host, snapshot: first, observedAt: 1 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, {
    settings: { taskSource: "Codex", activeQueueEnabled: true },
    mockTimers: true,
  });
  const key = fakeKey("blank-route");
  const gate = defer();
  const nextWrite = defer();
  let writes = 0;
  context.mock.method(key.action, "setImage", async (image: string) => {
    if (++writes === 2) {
      nextWrite.resolve();
      await gate.promise;
    }
    key.images.push(decodeURIComponent(image));
  });
  context.after(() => gate.resolve());
  deck.controller.registerAgent(0, key.action);
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Task A");

  deck.codex.localSnapshot = { host, snapshot: idleMicroSnapshot(), observedAt: 2 };
  await poll(context, deck);
  await nextWrite.promise;
  await deck.controller.sendAgent(0, 1, key.action);
  gate.resolve();
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "black");
  await deck.controller.sendAgent(0, 0, key.action);
  await deck.controller.sendAgent(0, 1, key.action);
  await deck.controller.sendAgent(0, 0, key.action);

  assert.deepEqual(deck.codex.sends, [
    [0, 1, "thread-a"],
    [0, 0, "thread-a"],
  ]);
});

test("a blank unassigned slot keeps the prior displayed assignment until delivered, then clears input", async (context) => {
  const deck = createDeck();
  const first = idleMicroSnapshot();
  first.slots = [first.slots[0]!];
  first.slots[0]!.title = "Task A";
  first.slots[0]!.threadKey = "thread-a";
  deck.codex.localSnapshot = { host, snapshot: first, observedAt: 1 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { settings: { taskSource: "Codex" }, mockTimers: true });
  const key = fakeKey("unassigned-route");
  const gate = defer();
  const nextWrite = defer();
  let writes = 0;
  context.mock.method(key.action, "setImage", async (image: string) => {
    if (++writes === 2) {
      nextWrite.resolve();
      await gate.promise;
    }
    key.images.push(decodeURIComponent(image));
  });
  context.after(() => gate.resolve());
  deck.controller.registerAgent(0, key.action);
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Task A");

  const empty = idleMicroSnapshot();
  empty.slots = [];
  deck.codex.localSnapshot = { host, snapshot: empty, observedAt: 2 };
  await poll(context, deck);
  await nextWrite.promise;
  await deck.controller.sendAgent(0, 1, key.action);
  gate.resolve();
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Not assigned");
  await deck.controller.sendAgent(0, 0, key.action);
  await assert.rejects(deck.controller.sendAgent(0, 1, key.action), /No Codex task is assigned/);
  await deck.controller.sendAgent(0, 0, key.action);

  assert.deepEqual(deck.codex.sends, [
    [0, 1, "thread-a"],
    [0, 0, "thread-a"],
  ]);
});

test("input never dispatches a displayed assignment whose source is no longer selected", async (context) => {
  const deck = createDeck();
  const codexInput = idleMicroSnapshot();
  codexInput.slots[0]!.status = "unread";
  codexInput.slots[0]!.title = "Codex task";
  codexInput.slots[0]!.threadKey = "thread-codex";
  deck.codex.localSnapshot = { host, snapshot: codexInput, observedAt: 1 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  deck.t3Code.health = { state: "ready", changedAt: 1 };
  deck.t3Code.slots = [
    {
      id: 0,
      sourceSlot: 0,
      taskSource: "t3code",
      host,
      threadKey: "thread-t3",
      title: "T3 task",
      status: "unread",
      selected: false,
      activityAt: 1,
      observedAt: 1,
    },
  ];
  await startDeck(context, deck, {
    settings: { taskSource: "T3 Code", activeQueueEnabled: true },
    mockTimers: true,
  });
  const key = fakeKey("source-removed");
  const gate = defer();
  const nextWrite = defer();
  let writes = 0;
  context.mock.method(key.action, "setImage", async (image: string) => {
    if (++writes === 2) {
      nextWrite.resolve();
      await gate.promise;
    }
    key.images.push(decodeURIComponent(image));
  });
  context.after(() => gate.resolve());
  deck.controller.registerAgent(0, key.action);
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "T3 task");

  deck.controller.setAgentDisplaySettings({ taskSource: "Codex", activeQueueEnabled: true });
  await nextWrite.promise;
  await deck.controller.sendAgent(0, 1, key.action);
  await deck.controller.sendAgent(0, 0, key.action);
  assert.deepEqual(deck.t3Code.opens, [], "the disabled source receives no input");
  assert.deepEqual(deck.codex.sends, [], "the undelivered Codex task receives no input");

  gate.resolve();
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Codex task");
  await deck.controller.sendAgent(0, 1, key.action);
  await deck.controller.sendAgent(0, 0, key.action);
  assert.deepEqual(deck.codex.sends, [
    [0, 1, "thread-codex"],
    [0, 0, "thread-codex"],
  ]);
});

test("re-registration does not inherit the prior displayed route before its first delivery", async (context) => {
  const deck = createDeck();
  const task = (title: string, threadKey: string) => {
    const input = idleMicroSnapshot();
    input.slots[0]!.title = title;
    input.slots[0]!.threadKey = threadKey;
    return input;
  };
  deck.codex.localSnapshot = { host, snapshot: task("Task A", "thread-a"), observedAt: 1 };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { settings: { taskSource: "Codex" }, mockTimers: true });
  const old = fakeKey("reused-route");
  deck.controller.registerAgent(0, old.action);
  await drain();
  assert.equal(keyLabel(old.images.at(-1)), "Task A");
  deck.controller.unregisterAgent(old.action);

  deck.codex.localSnapshot = { host, snapshot: task("Task B", "thread-b"), observedAt: 2 };
  await poll(context, deck);
  const next = fakeKey("reused-route");
  const gate = defer();
  const firstWrite = defer();
  context.mock.method(next.action, "setImage", async (image: string) => {
    firstWrite.resolve();
    await gate.promise;
    next.images.push(decodeURIComponent(image));
  });
  context.after(() => gate.resolve());
  deck.controller.registerAgent(0, next.action);
  await firstWrite.promise;
  await deck.controller.sendAgent(0, 1, next.action);
  gate.resolve();
  await drain();
  assert.equal(keyLabel(next.images.at(-1)), "Task B");
  await deck.controller.sendAgent(0, 0, next.action);
  await deck.controller.sendAgent(0, 1, next.action);
  await deck.controller.sendAgent(0, 0, next.action);

  assert.deepEqual(deck.codex.sends, [
    [0, 1, "thread-b"],
    [0, 0, "thread-b"],
    [0, 1, "thread-b"],
    [0, 0, "thread-b"],
  ]);
});

test("T3 Agent presses acknowledge the captured result and never send Codex phases", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 2_000 });
  let foregrounds = 0;
  const deck = createDeck({
    foregroundT3Code: async () => {
      foregrounds++;
    },
  });
  context.after(() => deck.controller.stop());
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  deck.controller.setAgentDisplaySettings({ taskSource: "T3 Code" });
  await settle();
  deck.t3Code.slots = [
    {
      id: 0,
      sourceSlot: 0,
      host,
      threadKey: "thread",
      title: "T3 task",
      status: "unread",
      taskSource: "t3code",
      selected: false,
      activityAt: 1_000,
      observedAt: Date.now(),
    },
  ];
  deck.t3Code.health = { state: "ready", changedAt: Date.now() };
  deck.codex.microBridge.sendAgent = async () => {
    throw new Error("T3 press reached Codex");
  };
  const key = fakeKey("t3-key");
  deck.controller.registerAgent(0, key.action);
  deck.controller.setAgentDisplaySettings({ taskSource: "T3 Code", activeQueueEnabled: true });
  await settle();
  assert.equal(keyLabel(key.images.at(-1)), "T3 task");
  assert.match(key.images.at(-1)!, /data-agent-host="T3"/);

  await deck.controller.sendAgent(0, 1, { id: "t3-key" });
  await deck.controller.sendAgent(0, 0, { id: "t3-key" });

  assert.equal(foregrounds, 1);
  assert.deepEqual(
    deck.t3Code.opens.map(({ threadKey, activityAt, status }) => [threadKey, activityAt, status]),
    [["thread", 1_000, "unread"]],
    "the source receives the exact displayed terminal identity",
  );
  assert.deepEqual(deck.t3Code.slots, []);
  assert.equal(keyLabel(key.images.at(-1)), "black", "the acknowledged result leaves the queue");
});

test("overlapping refresh triggers share one source poll, and an Agent press-down does not refresh", async (context) => {
  const deck = createDeck();
  deck.codex.localSnapshot = { host, snapshot: createMicroSnapshot(), observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { mockTimers: true });
  assert.equal(deck.codex.refreshes, 1, "start polls the source once");

  await deck.controller.sendAgent(0, 1, { id: "key" });
  await drain();
  assert.equal(deck.codex.refreshes, 1, "a press-down does not trigger another poll");

  let releasePoll!: () => void;
  deck.codex.refreshGate = new Promise<void>((resolve) => {
    releasePoll = resolve;
  });
  context.mock.timers.tick(1_200);
  await eventually(() => assert.equal(deck.codex.refreshes, 2));

  await deck.controller.sendAgent(0, 0, { id: "key" });
  await drain();
  assert.equal(deck.codex.refreshes, 2, "the release joins the poll that is still in flight");

  deck.codex.refreshGate = undefined;
  releasePoll();
  await drain();
  assert.equal(deck.codex.refreshes, 2, "settling the shared poll starts no additional poll");

  await poll(context, deck);
  assert.equal(deck.codex.refreshes, 3, "the next scheduled poll runs once the shared one has settled");
});

test("animated Agent frames clear each registration title once", async (context) => {
  const deck = createDeck();
  const input = createMicroSnapshot();
  for (const slot of input.slots) {
    slot.status = "working";
    slot.selected = false;
  }
  deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { mockTimers: true });
  const keys = registerAgents(deck.controller, 6);
  await drain();
  const initialImages = keys.map((key) => key.images.length);
  for (let frame = 0; frame < 120; frame++) {
    context.mock.timers.tick(500);
    await drain();
  }
  assert.deepEqual(
    keys.map((key) => key.images.length - initialImages[keys.indexOf(key)]!),
    [120, 120, 120, 120, 120, 120],
  );
  assert.deepEqual(
    keys.map((key) => key.titles),
    [[""], [""], [""], [""], [""], [""]],
  );
});

function titleEvents(context: TestContext) {
  const listeners = new Set<(event: TitleParametersDidChangeEvent) => void>();
  context.mock.method(
    streamDeck.actions,
    "onTitleParametersDidChange",
    (listener: (event: TitleParametersDidChangeEvent) => void) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  );
  return {
    size: () => listeners.size,
    dispatch: (key: FakeKey, title: string) => {
      for (const listener of listeners) listener({ action: key.action, payload: { title } } as never);
    },
  };
}

function defer<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("slow animated SDK passes release same-key source presses before the consumer drains", async (context) => {
  const deck = createDeck();
  const task = (threadKey: string): RoutedAgentSlot => ({
    id: 0,
    sourceSlot: 0,
    host,
    threadKey,
    title: threadKey,
    status: "working",
    taskSource: "t3code",
    selected: false,
    workStartedAt: 1,
    observedAt: Date.now(),
  });
  const firstTask = task("First captured");
  const nextTask = task("Next captured");
  deck.t3Code.slots = [firstTask];
  deck.t3Code.health = { state: "ready", changedAt: 1 };
  deck.t3Code.open = async (assignment) => {
    deck.t3Code.opens.push(assignment);
    deck.t3Code.slots = [nextTask];
    return true;
  };
  await startDeck(context, deck, { settings: { taskSource: "T3 Code" }, mockTimers: true });
  const key = fakeKey("slow-animated-input");
  const gates: ReturnType<typeof defer<void>>[] = [];
  let active = 0;
  let maximum = 0;
  context.mock.method(key.action, "setImage", async (image: string) => {
    const gate = defer();
    gates.push(gate);
    maximum = Math.max(maximum, ++active);
    await gate.promise;
    active--;
    key.images.push(decodeURIComponent(image));
  });
  context.after(() => {
    for (const gate of gates) gate.resolve();
  });
  deck.controller.registerAgent(0, key.action);
  await drain();
  let firstDone = false;
  let nextDone = false;
  const first = deck.controller.sendAgent(0, 1, key.action).then(() => {
    firstDone = true;
  });
  await drain();
  const release = deck.controller.sendAgent(0, 0, key.action);
  const next = deck.controller.sendAgent(0, 1, key.action).then(() => {
    nextDone = true;
  });
  for (let pass = 0; pass < 4; pass++) {
    context.mock.timers.tick(500);
    gates[pass]!.resolve();
    await drain();
    assert.equal(gates.length, pass + 2, "a newer animated pass stays held after each slow delivery");
  }
  context.diagnostic(
    JSON.stringify({ firstDone, nextDone, opens: deck.t3Code.opens.length, sdkPasses: gates.length, maximum }),
  );
  assert.equal(firstDone, true, "the first press waits only for its own display pass");
  assert.equal(nextDone, true, "the next same-key press progresses while animation is still pending");
  assert.deepEqual(
    deck.t3Code.opens.map(({ threadKey }) => threadKey),
    ["First captured", "Next captured"],
  );
  assert.equal(maximum, 1, "SDK calls stay serial");
  assert.equal(keyLabel(key.images.at(-1)), "Next captured");
  deck.controller.stop();
  gates.at(-1)!.resolve();
  await Promise.all([first, release, next]);
});

test("a later public display request succeeds after an earlier SDK pass fails", async (context) => {
  const deck = createDeck();
  await startDeck(context, deck, { mockTimers: true });
  const key = fakeKey("separate-pass-errors");
  deck.controller.registerHostToggle(key.action);
  await drain();
  const gate = defer();
  let calls = 0;
  context.mock.method(key.action, "setImage", async (image: string) => {
    if (++calls === 1) {
      await gate.promise;
      throw new Error("first SDK pass failed");
    }
    key.images.push(decodeURIComponent(image));
  });
  context.after(() => gate.resolve());
  deck.codex.localHealth = { state: "ready", changedAt: 2 };
  const failed = assert.rejects(deck.controller.toggleTargetHost(), /first SDK pass failed/);
  await drain();
  deck.codex.localHealth = { state: "offline", changedAt: 3 };
  const later = deck.controller.toggleTargetHost();
  const result = later.then(
    () => "success",
    () => "old error",
  );
  gate.resolve();
  await failed;
  const outcome = await result;
  context.diagnostic(JSON.stringify({ outcome, sdkCalls: calls }));
  assert.equal(outcome, "success", "successful queued delivery does not inherit an older failure");
  assert.equal(calls, 2);
  assert.match(key.images.at(-1)!, /data-host-health="offline"/);
});

for (const change of ["identical", "demand cancellation", "stop cancellation"] as const) {
  test(`${change} OpenCode demand joins secret creation and uses the latest local host`, {
    skip: process.platform === "win32" ? "OpenCode collection runs only on macOS" : false,
  }, async (context) => {
    await isolateHome(context);
    const entered = defer();
    const gate = defer();
    const originalOpen = fsPromises.open;
    let preparations = 0;
    const mockedOpen = context.mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
      const creating = typeof args[0] === "string" && args[0].endsWith("opencode-identity.key") && args[2] === 0o600;
      if (creating) preparations++;
      const handle = await originalOpen(...args);
      if (creating) {
        const originalWrite = handle.writeFile.bind(handle);
        context.mock.method(handle, "writeFile", async (...writeArgs: Parameters<typeof handle.writeFile>) => {
          entered.resolve();
          await gate.promise;
          return originalWrite(...writeArgs);
        });
      }
      return handle;
    });
    syncBuiltinESMExports();
    context.after(() => {
      gate.resolve();
      mockedOpen.mock.restore();
      syncBuiltinESMExports();
    });
    const ready: OpenCodeCollectorSnapshot = {
      version: 1,
      observedAt: 1,
      connections: [
        {
          connectionId: "local",
          health: "ready",
          complete: true,
          observedAt: 1,
          tasks: [{ source: "opencode", connectionId: "local", sessionId: "task", label: "Task", status: "working" }],
        },
      ],
    };
    let collectors = 0;
    context.mock.method(OpenCodeCollector.prototype, "start", async () => {
      collectors++;
      return ready;
    });
    context.mock.method(OpenCodeCollector.prototype, "stop", async () => {});
    context.mock.method(OpenCodeCollector.prototype, "snapshot", () => ready);
    const source = new OpenCodeSource(() => {});
    context.after(() => source.stop());
    const first = source.syncDemand(new Set<TaskSourceName>(["OpenCode"]), host, false);
    await entered.promise;
    if (change === "demand cancellation") await source.syncDemand(new Set<TaskSourceName>(["Codex"]), host, false);
    if (change === "stop cancellation") source.stop();
    const latestHost = { ...host, hostId: "latest-local-host" };
    const second = source.syncDemand(new Set<TaskSourceName>(["OpenCode"]), latestHost, false);
    await drain();
    gate.resolve();
    await Promise.all([first, second]);
    context.diagnostic(JSON.stringify({ preparations, collectors, health: source.openCodeHealth.state }));
    assert.equal(preparations, 1);
    assert.equal(collectors, 1, "only one collector is prepared for identical pending demand");
    assert.equal(source.openCodeHealth.state, "ready");
    assert.equal(source.openCodeSlots[0]!.host.hostId, "latest-local-host");
  });
}

test("OpenCode hides tasks started by T3 Code only while the T3 Code source is selected", {
  skip: process.platform === "win32" ? "OpenCode collection runs only on macOS" : false,
}, async (context) => {
  await isolateHome(context);
  const task = (sessionId: string, extra: Partial<OpenCodeTask> = {}): OpenCodeTask => ({
    source: "opencode",
    connectionId: "local",
    sessionId,
    label: sessionId,
    status: "working",
    ...extra,
  });
  const ready: OpenCodeCollectorSnapshot = {
    version: 1,
    observedAt: 1,
    connections: [
      {
        connectionId: "local",
        health: "ready",
        complete: true,
        observedAt: 1,
        tasks: [
          task("t3", { startedByT3: true }),
          task("own"),
          task("t3-asks", { startedByT3: true, status: "attention" }),
        ],
      },
    ],
  };
  context.mock.method(OpenCodeCollector.prototype, "start", async () => ready);
  context.mock.method(OpenCodeCollector.prototype, "stop", async () => {});
  context.mock.method(OpenCodeCollector.prototype, "snapshot", () => ready);
  const source = new OpenCodeSource(() => {});
  context.after(() => source.stop());
  const titles = () => source.openCodeSlots.map((slot) => [slot.title, slot.sourceSlot]);
  await source.syncDemand(new Set<TaskSourceName>(["OpenCode"]), host, false);
  const all = [
    ["t3", 0],
    ["own", 1],
    ["t3-asks", 2],
  ];
  assert.deepEqual(titles(), all);
  await source.syncDemand(new Set<TaskSourceName>(["Codex", "OpenCode", "T3 Code"]), host, false);
  assert.deepEqual(titles(), [["own", 0]]);
  await source.syncDemand(new Set<TaskSourceName>(["Codex", "OpenCode"]), host, false);
  assert.deepEqual(titles(), all);
});

for (const cancel of ["demand", "stop"] as const) {
  test(`OpenCode ${cancel} cancellation cannot let an old preparation clear its replacement`, {
    skip: process.platform === "win32" ? "OpenCode collection runs only on macOS" : false,
  }, async (context) => {
    await isolateHome(context);
    const entered = [defer(), defer()];
    const gates = [defer(), defer()];
    const ready: OpenCodeCollectorSnapshot = {
      version: 1,
      observedAt: 1,
      connections: [
        {
          connectionId: "local",
          health: "ready",
          complete: true,
          observedAt: 1,
          tasks: [],
        },
      ],
    };
    let collectors = 0;
    const stopped: OpenCodeCollector[] = [];
    context.mock.method(OpenCodeCollector.prototype, "start", async () => {
      const index = collectors++;
      entered[index]!.resolve();
      await gates[index]!.promise;
      return ready;
    });
    context.mock.method(OpenCodeCollector.prototype, "stop", async function (this: OpenCodeCollector) {
      stopped.push(this);
    });
    context.mock.method(OpenCodeCollector.prototype, "snapshot", () => ready);
    const source = new OpenCodeSource(() => {});
    context.after(() => {
      source.stop();
      for (const gate of gates) gate.resolve();
    });
    const first = source.syncDemand(new Set<TaskSourceName>(["OpenCode"]), host, false);
    await entered[0]!.promise;
    const old = source.openCodeCollector;
    if (cancel === "stop") source.stop();
    else await source.syncDemand(new Set<TaskSourceName>(["Codex"]), host, false);
    const replacement = source.syncDemand(new Set<TaskSourceName>(["OpenCode"]), host, false);
    await entered[1]!.promise;
    const current = source.openCodeCollector;
    assert.notEqual(current, old);
    gates[0]!.resolve();
    await first;
    let joinedDone = false;
    const joined = source
      .syncDemand(new Set<TaskSourceName>(["OpenCode"]), { ...host, hostId: "replacement-host" }, false)
      .then(() => {
        joinedDone = true;
      });
    await drain();
    assert.equal(joinedDone, false, "old finally cannot clear the still-pending replacement");
    assert.equal(source.openCodeCollector, current);
    assert.equal(source.openCodeHealth.state, "connecting", "old result cannot publish readiness");
    assert.ok(stopped.includes(old!));
    assert.ok(!stopped.includes(current!));
    gates[1]!.resolve();
    await Promise.all([replacement, joined]);
    assert.equal(collectors, 2);
    assert.equal(source.openCodeHealth.state, "ready");
  });
}

test("OpenCode failed preparation retries once per 30 seconds on the controller clock and stop clears retired state", {
  skip: process.platform === "win32" ? "OpenCode collection runs only on macOS" : false,
}, async (context) => {
  await isolateHome(context);
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const deck = createDeck({ realOpenCode: true });
  let notifications = 0;
  const unsubscribe = deck.openCode.subscribe(() => {
    notifications++;
  });
  context.after(unsubscribe);
  context.mock.method(streamDeck.settings, "getGlobalSettings", (async () => ({ taskSource: "OpenCode" })) as never);
  const gates = [
    defer<OpenCodeCollectorSnapshot>(),
    defer<OpenCodeCollectorSnapshot>(),
    defer<OpenCodeCollectorSnapshot>(),
  ];
  const snapshots = new WeakMap<OpenCodeCollector, OpenCodeCollectorSnapshot>();
  const snapshotFor = (title: string): OpenCodeCollectorSnapshot => ({
    version: 1,
    observedAt: Date.now(),
    connections: [
      {
        connectionId: "local",
        health: "ready",
        complete: true,
        observedAt: Date.now(),
        tasks: [{ source: "opencode", connectionId: "local", sessionId: title, label: title, status: "working" }],
      },
    ],
  });
  let starts = 0;
  let active = 0;
  let maximumActive = 0;
  context.mock.method(OpenCodeCollector.prototype, "start", async function (this: OpenCodeCollector) {
    const index = starts++;
    active++;
    maximumActive = Math.max(maximumActive, active);
    try {
      if (index === 0) throw new Error("fixture preparation failed");
      const snapshot = await gates[index]!.promise;
      snapshots.set(this, snapshot);
      return snapshot;
    } finally {
      active--;
    }
  });
  context.mock.method(OpenCodeCollector.prototype, "stop", async () => {});
  context.mock.method(OpenCodeCollector.prototype, "snapshot", function (this: OpenCodeCollector) {
    return snapshots.get(this) ?? { version: 1, observedAt: 0, connections: [] };
  });
  context.after(() => {
    for (const gate of gates) gate.resolve(snapshotFor("cleanup"));
    deck.controller.stop();
  });
  await deck.controller.start();
  await eventually(() => assert.equal(deck.openCode.openCodeHealth.state, "degraded"));
  assert.equal(starts, 1);
  assert.equal(deck.openCode.openCodeSlots.length, 0);

  const advance = async (count: number) => {
    for (let tick = 0; tick < count; tick++) {
      context.mock.timers.tick(1_200);
      await drain();
    }
  };
  await advance(24);
  assert.equal(starts, 1, "a failed preparation waits for the 30-second boundary");
  await advance(1);
  await eventually(() => assert.equal(starts, 2));
  assert.equal(deck.openCode.openCodeHealth.state, "connecting");
  await advance(5);
  assert.equal(starts, 2, "clock ticks share the held retry preparation");
  assert.equal(maximumActive, 1, "preparations never overlap");
  gates[1]!.resolve(snapshotFor("Recovered"));
  await eventually(() => assert.equal(deck.openCode.openCodeHealth.state, "ready"));
  assert.deepEqual(
    deck.openCode.openCodeSlots.map((slot) => slot.title),
    ["Recovered"],
  );
  await advance(5);
  assert.equal(starts, 2, "the recovered collector keeps its own cadence");

  const beforeStop = notifications;
  deck.controller.stop();
  await drain();
  assert.ok(notifications > beforeStop, "stop notifies the cleared state");
  assert.equal(deck.openCode.openCodeSlots.length, 0, "stop clears published slots");
  assert.equal(deck.openCode.openCodeHealth.state, "connecting");
  assert.equal(deck.openCode.openCodeHealth.reason, "awaiting-snapshot");
  await advance(30);
  assert.equal(starts, 2, "no retry runs after demand ends");

  await deck.controller.start();
  await eventually(() => assert.equal(starts, 3));
  assert.equal(deck.openCode.openCodeCollector !== undefined, true);
  assert.equal(deck.openCode.openCodeSlots.length, 0, "restart does not restore the retired snapshot");
  assert.equal(deck.openCode.openCodeHealth.state, "connecting");
  await advance(5);
  assert.equal(starts, 3, "restart joins its held preparation without overlap");
  gates[2]!.resolve(snapshotFor("Current"));
  await eventually(() => assert.equal(deck.openCode.openCodeHealth.state, "ready"));
  assert.deepEqual(
    deck.openCode.openCodeSlots.map((slot) => slot.title),
    ["Current"],
  );
  assert.equal(maximumActive, 1);

  deck.controller.setAgentDisplaySettings({ taskSource: "Codex" });
  await drain();
  assert.equal(deck.openCode.openCodeSlots.length, 0, "demand removal clears published slots");
  assert.equal(deck.openCode.openCodeHealth.state, "connecting");
  await advance(30);
  assert.equal(starts, 3, "demand removal stops clock retries");
  deck.controller.stop();
});

test("OpenCode demand follows a task source set", {
  skip: process.platform === "win32" ? "OpenCode collection runs only on macOS" : false,
}, async (context) => {
  await isolateHome(context);
  const ready: OpenCodeCollectorSnapshot = {
    version: 1,
    observedAt: 1,
    connections: [
      {
        connectionId: "local",
        health: "ready",
        complete: true,
        observedAt: 1,
        tasks: [],
      },
    ],
  };
  let collectors = 0;
  context.mock.method(OpenCodeCollector.prototype, "start", async () => {
    collectors++;
    return ready;
  });
  context.mock.method(OpenCodeCollector.prototype, "stop", async () => {});
  context.mock.method(OpenCodeCollector.prototype, "snapshot", () => ready);
  const source = new OpenCodeSource(() => {});
  context.after(() => source.stop());
  await source.syncDemand(parseTaskSources({ taskSources: ["Codex", "T3 Code"] }), host, false);
  await drain();
  assert.equal(collectors, 0, "a set without OpenCode starts no collector");
  assert.equal(source.openCodeCollector, undefined);
  await source.syncDemand(parseTaskSources({ taskSources: ["Codex", "OpenCode"] }), host, false);
  await drain();
  assert.equal(collectors, 1);
  assert.equal(source.openCodeHealth.state, "ready");
});

test("SDK delivery coalesces source, settings, and animation revisions while preserving a held assignment", async (context) => {
  const deck = createDeck();
  const input = createMicroSnapshot();
  input.slots.forEach((slot) => {
    slot.status = "idle";
    slot.selected = false;
  });
  input.slots[0]!.status = "working";
  deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { settings: { taskSource: "All" }, mockTimers: true });
  const key = fakeKey("held-sdk");
  const gate = defer();
  const started: string[] = [];
  context.mock.method(key.action, "setImage", async (image: string) => {
    started.push(decodeURIComponent(image));
    if (started.length === 1) await gate.promise;
    key.images.push(decodeURIComponent(image));
  });
  deck.controller.registerAgent(0, key.action);
  await drain();
  await deck.controller.sendAgent(0, 1, { id: key.action.id });
  context.mock.timers.tick(500);
  await drain();
  deck.openCode.openCodeSlots = [
    {
      id: 0,
      sourceSlot: 0,
      taskSource: "opencode",
      host,
      threadKey: "remote\0revision",
      title: "Intermediate",
      status: "complete",
      selected: false,
      activityAt: Date.now(),
      observedAt: Date.now(),
    },
  ];
  deck.controller.setAgentDisplaySettings({ taskSource: "All", activeQueueEnabled: true });
  await drain();
  deck.openCode.openCodeSlots[0]!.title = "Final remote";
  deck.controller.setAgentDisplaySettings({ taskSource: "All", activeQueueEnabled: false, showContextRings: false });
  await drain();
  assert.equal(started.length, 1, "the SDK must not receive overlapping revisions");
  gate.resolve();
  await drain();
  assert.deepEqual(key.images.map(keyLabel), ["Task 1", "Final remote"]);
  await deck.controller.sendAgent(0, 0, { id: key.action.id });
  assert.deepEqual(deck.codex.sends, [
    [0, 1, input.slots[0]!.threadKey],
    [0, 0, input.slots[0]!.threadKey],
  ]);
  await deck.controller.toggleTargetHost();
  assert.equal(started.length, 2, "an unchanged final picture is not sent again");
});

test("SDK delivery continues a queued revision after failure without retrying the failed revision in a loop", async (context) => {
  const deck = createDeck();
  await startDeck(context, deck, { mockTimers: true });
  const key = fakeKey("queued-after-failure");
  deck.controller.registerHostToggle(key.action);
  await drain();
  const gate = defer();
  let calls = 0;
  context.mock.method(key.action, "setImage", async (image: string) => {
    calls++;
    if (calls === 1) {
      await gate.promise;
      throw new Error("held image failed");
    }
    key.images.push(decodeURIComponent(image));
  });
  deck.codex.localHealth = { state: "ready", changedAt: 2 };
  const first = deck.controller.toggleTargetHost();
  const rejected = assert.rejects(first, /held image failed/);
  await drain();
  deck.codex.localHealth = { state: "offline", changedAt: 3 };
  const next = deck.controller.toggleTargetHost().catch(() => undefined);
  await drain();
  assert.equal(calls, 1, "a pending SDK write serializes the later revision");
  gate.resolve();
  await Promise.all([rejected, next]);
  assert.equal(calls, 2, "the accumulated revision follows the rejection");
  assert.match(key.images.at(-1)!, /data-host-health="offline"/);
  await drain();
  assert.equal(calls, 2, "no timer or tight retry is introduced");
});

test("SDK delivery does not send another image to a retired registration after its held title completes", async (context) => {
  const events = titleEvents(context);
  const deck = createDeck();
  await startDeck(context, deck, { mockTimers: true });
  const old = fakeKey("retired-sdk");
  deck.controller.registerHostToggle(old.action);
  await drain();
  const gate = defer();
  context.mock.method(old.action, "setTitle", async (title: string) => {
    old.titles.push(title);
    await gate.promise;
  });
  events.dispatch(old, "External");
  const pending = deck.controller.toggleTargetHost();
  await drain();
  deck.codex.localHealth = { state: "ready", changedAt: 2 };
  const queued = deck.controller.toggleTargetHost();
  await drain();
  deck.controller.unregisterHostToggle(old.action);
  const next = fakeKey(old.action.id);
  deck.controller.registerHostToggle(next.action);
  gate.resolve();
  await Promise.all([pending, queued]);
  await drain();
  assert.equal(old.images.length, 1, "the retired action receives no queued image");
  assert.equal(next.images.length, 1, "a same-id registration has its own delivery cache");
  assert.deepEqual(next.titles, [""]);
});

test("SDK delivery across stop and restart does not inherit the held generation's image cache", async (context) => {
  const deck = createDeck();
  await startDeck(context, deck, { mockTimers: true });
  const key = fakeKey("restarted-sdk");
  const gate = defer();
  let writes = 0;
  context.mock.method(key.action, "setImage", async (image: string) => {
    writes++;
    if (writes === 1) await gate.promise;
    key.images.push(decodeURIComponent(image));
  });
  deck.controller.registerHostToggle(key.action);
  await drain();
  deck.controller.stop();
  const restarting = deck.controller.start();
  await drain();
  assert.equal(writes, 1, "restart does not overlap the old SDK call");
  gate.resolve();
  await restarting;
  await drain();
  assert.equal(writes, 2, "the new generation sends even an identical image itself");
  assert.deepEqual(key.titles, ["", ""], "the new generation clears its own title");
});

test("concurrent public renders share a title clear and retry a failed clear with unchanged image", async (context) => {
  const events = titleEvents(context);
  const deck = createDeck();
  await startDeck(context, deck, { mockTimers: true });
  const key = fakeKey("shared-title");
  deck.controller.registerAgent(0, key.action);
  await drain();
  const gate = defer();
  context.mock.method(key.action, "setTitle", async (title: string) => {
    key.titles.push(title);
    await gate.promise;
  });
  events.dispatch(key, "External");
  const first = deck.controller.toggleTargetHost();
  const second = deck.controller.toggleTargetHost();
  await drain();
  assert.deepEqual(key.titles, ["", ""]);
  assert.equal(key.images.length, 1);
  gate.resolve();
  await Promise.all([first, second]);

  let failed = false;
  context.mock.method(key.action, "setTitle", async (title: string) => {
    key.titles.push(title);
    if (!failed) {
      failed = true;
      throw new Error("title send failed");
    }
  });
  events.dispatch(key, "External again");
  await assert.rejects(deck.controller.toggleTargetHost(), /title send failed/);
  await deck.controller.toggleTargetHost();
  assert.deepEqual(key.titles, ["", "", "", ""]);
  assert.equal(key.images.length, 1, "retrying the title does not resend a successful image");
});

test("a rejected image retries without repeating a successful title clear", async (context) => {
  const events = titleEvents(context);
  const deck = createDeck();
  await startDeck(context, deck, { mockTimers: true });
  const key = fakeKey("image-retry");
  deck.controller.registerHostToggle(key.action);
  await drain();
  deck.codex.localHealth = { state: "ready", changedAt: 2 };
  let failed = false;
  context.mock.method(key.action, "setImage", async (image: string) => {
    if (!failed) {
      failed = true;
      throw new Error("image send failed");
    }
    key.images.push(decodeURIComponent(image));
  });
  events.dispatch(key, "External");
  await assert.rejects(deck.controller.toggleTargetHost(), /image send failed/);
  await drain();
  await deck.controller.toggleTargetHost();
  assert.deepEqual(key.titles, ["", ""]);
  assert.equal(key.images.length, 2);
});

test("disappearance and same-id registration isolate late title completion for Agent and host keys", async (context) => {
  const events = titleEvents(context);
  const deck = createDeck();
  await startDeck(context, deck, { mockTimers: true });
  for (const kind of ["agent", "host"] as const) {
    const old = fakeKey(kind);
    const oldGate = defer();
    context.mock.method(old.action, "setTitle", async (title: string) => {
      old.titles.push(title);
      await oldGate.promise;
    });
    if (kind === "agent") deck.controller.registerAgent(0, old.action);
    else deck.controller.registerHostToggle(old.action);
    await drain();
    if (kind === "agent") deck.controller.unregisterAgent({ id: kind });
    else deck.controller.unregisterHostToggle({ id: kind });
    const next = fakeKey(kind);
    if (kind === "agent") deck.controller.registerAgent(0, next.action);
    else deck.controller.registerHostToggle(next.action);
    await drain();
    assert.deepEqual(next.titles, [], "the next context waits for the already-started SDK call");
    oldGate.resolve();
    await drain();
    assert.deepEqual(next.titles, [""], "the new context sends its own clear");
    events.dispatch(next, "External after registration");
    await deck.controller.toggleTargetHost();
    assert.deepEqual(next.titles, ["", ""], "the old success cannot suppress a new context clear");
    if (kind === "agent") deck.controller.registerAgent(0, next.action);
    else deck.controller.registerHostToggle(next.action);
    await drain();
    assert.deepEqual(next.titles, ["", "", ""], "even the same action object starts a fresh registration");
    if (kind === "agent") deck.controller.unregisterAgent({ id: kind });
    else deck.controller.unregisterHostToggle({ id: kind });
  }
});

test("nonempty title events survive an in-flight clear, ignore empty echoes, and dispose across restart", async (context) => {
  const events = titleEvents(context);
  const deck = createDeck();
  await startDeck(context, deck, { mockTimers: true });
  const key = fakeKey("external-title");
  deck.controller.registerAgent(0, key.action);
  await drain();
  const gate = defer();
  context.mock.method(key.action, "setTitle", async (title: string) => {
    key.titles.push(title);
    events.dispatch(key, "");
    await gate.promise;
  });
  events.dispatch(key, "External");
  const clear = deck.controller.toggleTargetHost();
  await drain();
  events.dispatch(key, "Changed during send");
  gate.resolve();
  await clear;
  await deck.controller.toggleTargetHost();
  await deck.controller.toggleTargetHost();
  assert.deepEqual(key.titles, ["", "", ""]);
  assert.equal(key.images.length, 1);
  assert.equal(events.size(), 1);
  deck.controller.stop();
  assert.equal(events.size(), 0);
  events.dispatch(key, "Stopped");
  await deck.controller.start();
  assert.equal(events.size(), 1);
  assert.deepEqual(key.titles, ["", "", "", ""], "restart establishes a fresh title clear");
  deck.controller.stop();
  assert.equal(events.size(), 0);
});

test("nested SVG user icons render the labeled fallback instead of a truncated body", async (context) => {
  const deck = createDeck();
  const home = await startDeck(context, deck, { mockTimers: true });
  const iconRoot = join(agentDeckStateRoot(process.platform, home, home), "icons");
  await mkdir(iconRoot, { recursive: true });
  const nested =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><svg viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg><path d="M2 2h20v20H2z"/></svg>';
  await writeFile(join(iconRoot, "nested-icon.svg"), nested);
  const key = fakeKey("nested-icon-key");
  deck.controller.registerFixedAction(key.action, { kind: "local", keycapId: "nested-icon" });
  const image = await renderedKeyImage(key);
  assert.match(image, /data-icon-source="fallback-label"/);
  assert.match(image, />nested-icon<\/text>/);
  assert.doesNotMatch(image, /local-user-file/);
});

for (const kind of ["fixed", "Micro"] as const) {
  test(`a ${kind} key that appears again loads an icon added after its fallback was drawn`, async (context) => {
    const deck = createDeck();
    const input = createMicroSnapshot();
    input.layout.slots.ACT06 = { keycapId: "late-icon" };
    deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
    const home = await startDeck(context, deck, { mockTimers: true });
    const appear = async () => {
      const key = fakeKey("late-icon-key");
      if (kind === "fixed") deck.controller.registerFixedAction(key.action, { kind: "local", keycapId: "late-icon" });
      else deck.controller.registerMicroAction("ACT06", key.action);
      const image = await renderedKeyImage(key);
      if (kind === "fixed") deck.controller.unregisterFixedAction(key.action);
      else deck.controller.unregisterMicroAction(key.action);
      return image;
    };
    assert.match(await appear(), /data-icon-source="fallback-label"/);
    const iconRoot = join(agentDeckStateRoot(process.platform, home, home), "icons");
    await mkdir(iconRoot, { recursive: true });
    await writeFile(join(iconRoot, "late-icon.svg"), keycapMarkerSvg("LATE_MARKER"));
    assert.match(await appear(), /LATE_MARKER/);
  });
}

for (const outcome of ["disappearance", "replacement", "stop"] as const) {
  test(`a delayed fixed-key image cannot restore the title context after ${outcome}`, async (context) => {
    const deck = createDeck();
    const home = await startDeck(context, deck, { mockTimers: true });
    const iconDirectory = join(agentDeckStateRoot(process.platform, home, home), "icons");
    await mkdir(iconDirectory, { recursive: true });
    await writeFile(
      join(iconDirectory, "delayed-title-keycap.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 144 144"><rect width="144" height="144" fill="#f00"/></svg>',
    );
    const gate = defer();
    const reachedRead = defer();
    const readClosed = defer();
    const originalOpen = fsPromises.open;
    const opened = context.mock.method(fsPromises, "open", (async (...args: Parameters<typeof fsPromises.open>) => {
      if (basename(String(args[0])) !== "delayed-title-keycap.svg") return originalOpen(...args);
      reachedRead.resolve();
      await gate.promise;
      const handle = await originalOpen(...args);
      const originalClose = handle.close.bind(handle);
      context.mock.method(handle, "close", async () => {
        await originalClose();
        readClosed.resolve();
      });
      return handle;
    }) as typeof fsPromises.open);
    syncBuiltinESMExports();
    context.after(() => {
      opened.mock.restore();
      syncBuiltinESMExports();
    });
    const old = fakeKey("delayed-fixed-title");
    deck.controller.registerFixedAction(old.action, { kind: "local", keycapId: "delayed-title-keycap" });
    await reachedRead.promise;
    let replacement: FakeKey | undefined;
    if (outcome === "stop") deck.controller.stop();
    else {
      deck.controller.unregisterFixedAction({ id: old.action.id });
      if (outcome === "replacement") {
        replacement = fakeKey(old.action.id);
        deck.controller.registerFixedAction(replacement.action, { kind: "local", keycapId: "delayed-title-keycap" });
      }
    }
    gate.resolve();
    await readClosed.promise;
    if (replacement) await renderedKeyImage(replacement);
    else await drain();
    assert.deepEqual(old.titles, [], "a retired action cannot re-create a title clear");
    assert.deepEqual(old.images, [], "a retired action sends no delayed image");
    if (replacement) assert.deepEqual(replacement.titles, [""]);
    if (outcome === "stop") {
      await deck.controller.start();
      await renderedKeyImage(old);
      assert.deepEqual(old.titles, [""]);
    }
  });
}

test("local keycap icons accept safe IDs and reject escapes, non-regular files, and oversized files", async (context) => {
  const deck = createDeck();
  const home = await startDeck(context, deck);
  const stateRoot = agentDeckStateRoot(process.platform, home, home);
  const iconDirectory = join(stateRoot, "icons");
  await mkdir(join(iconDirectory, "nested"), { recursive: true });
  await writeFile(join(stateRoot, "parent-marker.svg"), keycapMarkerSvg("PARENT_MARKER"));
  await writeFile(join(iconDirectory, "nested", "slashed.svg"), keycapMarkerSvg("SLASHED_MARKER"));
  await writeFile(join(iconDirectory, "MIND+.svg"), keycapMarkerSvg("MIND_PLUS_MARKER"));
  await writeFile(join(iconDirectory, "MIND-.svg"), keycapMarkerSvg("MIND_MINUS_MARKER"));
  await writeFile(join(iconDirectory, "FAST.svg"), keycapMarkerSvg("FAST_MARKER"));
  await writeFile(join(iconDirectory, "custom-icon_1.svg"), keycapMarkerSvg("CUSTOM_MARKER"));
  const bounded = keycapMarkerSvg("BOUNDED_MARKER");
  const limit = 256 * 1024;
  await writeFile(join(iconDirectory, "BOUNDED.svg"), bounded + " ".repeat(limit - bounded.length));
  const oversized = keycapMarkerSvg("OVERSIZED_MARKER");
  await writeFile(join(iconDirectory, "OVERSIZED.svg"), oversized + " ".repeat(limit));
  await mkdir(join(iconDirectory, "FOLDER.svg"));

  const renderKeycap = async (keycapId: string): Promise<string> => {
    const key = fakeKey(`local-icon-${keycapId}`);
    deck.controller.registerFixedAction(key.action, { kind: "local", keycapId });
    return renderedKeyImage(key);
  };

  for (const [keycapId, marker] of [
    ["MIND+", "MIND_PLUS_MARKER"],
    ["MIND-", "MIND_MINUS_MARKER"],
    ["FAST", "FAST_MARKER"],
    ["custom-icon_1", "CUSTOM_MARKER"],
    ["BOUNDED", "BOUNDED_MARKER"],
  ] as const) {
    const image = await renderKeycap(keycapId);
    assert.match(image, /data-icon-source="local-user-file"/, `${keycapId} imports the local SVG`);
    assert.match(image, new RegExp(marker), `${keycapId} renders its local marker`);
  }

  for (const [keycapId, marker] of [
    ["../parent-marker", "PARENT_MARKER"],
    ["..\\parent-marker", "PARENT_MARKER"],
    ["nested/slashed", "SLASHED_MARKER"],
    ["nested\\slashed", "SLASHED_MARKER"],
    ["FOLDER", "FOLDER_MARKER"],
    ["OVERSIZED", "OVERSIZED_MARKER"],
  ] as const) {
    const image = await renderKeycap(keycapId);
    assert.match(image, /data-icon-source="fallback-label"/, `${keycapId} uses the fallback label`);
    assert.doesNotMatch(image, new RegExp(marker), `${keycapId} does not render rejected content`);
  }
});

test("local keycap icon reads reject symlinks, including escaping links", {
  skip: process.platform === "win32" ? "Symlink creation requires POSIX permissions" : false,
}, async (context) => {
  const deck = createDeck();
  const home = await startDeck(context, deck);
  const stateRoot = agentDeckStateRoot(process.platform, home, home);
  const iconDirectory = join(stateRoot, "icons");
  await mkdir(iconDirectory, { recursive: true });
  const outside = join(stateRoot, "outside.svg");
  await writeFile(outside, keycapMarkerSvg("OUTSIDE_MARKER"));
  await writeFile(join(iconDirectory, "INSIDE.svg"), keycapMarkerSvg("INSIDE_MARKER"));
  await symlink(outside, join(iconDirectory, "ESCAPE.svg"));
  await symlink(join(iconDirectory, "INSIDE.svg"), join(iconDirectory, "LINKED.svg"));

  const renderKeycap = async (keycapId: string): Promise<string> => {
    const key = fakeKey(`linked-icon-${keycapId}`);
    deck.controller.registerFixedAction(key.action, { kind: "local", keycapId });
    return renderedKeyImage(key);
  };

  const escaping = await renderKeycap("ESCAPE");
  assert.match(escaping, /data-icon-source="fallback-label"/);
  assert.doesNotMatch(escaping, /OUTSIDE_MARKER/);
  const linked = await renderKeycap("LINKED");
  assert.match(linked, /data-icon-source="fallback-label"/);
  assert.doesNotMatch(linked, /INSIDE_MARKER/);
});

test("local keycap icon reads stop at 256 KiB when a file grows during reading", async (context) => {
  const deck = createDeck();
  const home = await startDeck(context, deck);
  const stateRoot = agentDeckStateRoot(process.platform, home, home);
  const iconDirectory = join(stateRoot, "icons");
  await mkdir(iconDirectory, { recursive: true });
  const growPath = join(iconDirectory, "GROWING.svg");
  await writeFile(growPath, keycapMarkerSvg("GROWING_MARKER"));
  const originalOpen = fsPromises.open;
  let observedBytes = 0;
  let appended = false;
  const opened = context.mock.method(fsPromises, "open", (async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await originalOpen(...args);
    if (basename(String(args[0])) !== "GROWING.svg") return handle;
    const originalRead = handle.read.bind(handle);
    context.mock.method(handle, "read", (async (...readArgs: Parameters<typeof handle.read>) => {
      if (!appended) {
        appended = true;
        await appendFile(growPath, " ".repeat(256 * 1024));
      }
      const result = await originalRead(...readArgs);
      observedBytes += Number(result.bytesRead);
      return result;
    }) as typeof handle.read);
    return handle;
  }) as typeof fsPromises.open);
  syncBuiltinESMExports();
  context.after(() => {
    opened.mock.restore();
    syncBuiltinESMExports();
  });

  const key = fakeKey("growing-icon");
  deck.controller.registerFixedAction(key.action, { kind: "local", keycapId: "GROWING" });
  const image = await renderedKeyImage(key);
  assert.equal(appended, true);
  assert.ok(observedBytes <= 256 * 1024, `bounded read observed ${observedBytes} bytes`);
  assert.match(image, /data-icon-source="fallback-label"/);
  assert.doesNotMatch(image, /GROWING_MARKER/);
});

for (const held of ["T3 preparation", "T3 refresh", "quota"] as const) {
  test(`independent controller cadence publishes three Codex revisions during held ${held}`, async (context) => {
    const deck = createDeck();
    const gate = defer<void>();
    context.after(() => gate.resolve());
    let t3Refreshes = 0;
    if (held === "T3 preparation") deck.openCode.syncDemand = async () => gate.promise;
    deck.t3Code.refresh = async () => {
      t3Refreshes++;
      if (held === "T3 refresh") await gate.promise;
    };
    if (held === "quota") {
      const original = fsPromises.open;
      context.mock.method(fsPromises, "open", (async (...args: Parameters<typeof fsPromises.open>) => {
        if (String(args[0]).endsWith("widget-snapshot.json")) await gate.promise;
        return original(...args);
      }) as typeof fsPromises.open);
      syncBuiltinESMExports();
      context.after(syncBuiltinESMExports);
    }
    deck.codex.localHealth = { state: "ready", changedAt: 1 };
    deck.codex.refresh = async () => {
      deck.codex.refreshes++;
      const next = createMicroSnapshot();
      next.slots[0]!.title = `Local revision ${deck.codex.refreshes}`;
      deck.codex.localSnapshot = { host, snapshot: next, observedAt: Date.now() };
    };
    context.mock.timers.enable({ apis: ["setTimeout"] });
    context.mock.method(streamDeck.settings, "getGlobalSettings", (async () => ({})) as never);
    await isolateHome(context);
    context.after(() => deck.controller.stop());
    const key = fakeKey(`held-${held}`);
    deck.controller.registerAgent(0, key.action);
    void deck.controller.start();
    await drain();
    for (let revision = 1; revision <= 3; revision++) {
      if (revision > 1) {
        context.mock.timers.tick(1_200);
        await drain();
      }
      assert.equal(keyLabel(key.images.at(-1)), `Local revision ${revision}`);
    }
    assert.equal(t3Refreshes, 3, "the existing clock triggers T3 regardless of other pending owners");
  });
}

test("controller cadence keeps T3 moving while Codex and SDK are held", async (context) => {
  const deck = createDeck();
  const codexGate = defer<void>();
  const sdkGate = defer<void>();
  context.after(() => {
    codexGate.resolve();
    sdkGate.resolve();
  });
  let t3Refreshes = 0;
  deck.t3Code.refresh = async () => {
    t3Refreshes++;
  };
  deck.codex.refreshGate = codexGate.promise;
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(streamDeck.settings, "getGlobalSettings", (async () => ({})) as never);
  await isolateHome(context);
  context.after(() => deck.controller.stop());
  const key = fakeKey("held-sdk-and-codex");
  context.mock.method(key.action, "setImage", async () => sdkGate.promise);
  deck.controller.registerAgent(0, key.action);
  void deck.controller.start();
  await drain();
  for (let tick = 0; tick < 3; tick++) {
    context.mock.timers.tick(1_200);
    await drain();
  }
  assert.equal(deck.codex.refreshes, 1, "Codex polls do not overlap");
  assert.equal(t3Refreshes, 4, "T3 retains every independent 1200ms trigger");
});

test("late startup settings cannot alter a restarted controller or schedule its old clocks", async (context) => {
  const deck = createDeck();
  const gate = defer<AgentDisplaySettings>();
  context.after(() => gate.resolve({ taskSource: "T3 Code" }));
  let reads = 0;
  context.mock.method(streamDeck.settings, "getGlobalSettings", (async () =>
    ++reads === 1 ? gate.promise : { taskSource: "Codex" }) as never);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  await isolateHome(context);
  context.after(() => deck.controller.stop());
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  deck.codex.localSnapshot = { host, snapshot: createMicroSnapshot(), observedAt: Date.now() };
  const key = fakeKey("late-settings");
  deck.controller.registerAgent(0, key.action);
  const old = deck.controller.start();
  deck.controller.stop();
  await deck.controller.start();
  await drain();
  gate.resolve({ taskSource: "T3 Code" });
  await old;
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Task 1");
  assert.equal(deck.codex.refreshes, 1);
  context.mock.timers.tick(1_200);
  await drain();
  assert.equal(deck.codex.refreshes, 2, "only the new generation schedules a poll");
});

test("startup times out a stalled global settings read, starts Codex, and applies later settings", async (context) => {
  const deck = createDeck();
  const gate = defer<AgentDisplaySettings>();
  context.after(() => gate.resolve({}));
  context.mock.method(streamDeck.settings, "getGlobalSettings", (() => gate.promise) as never);
  const warnings: string[] = [];
  context.mock.method(streamDeck.logger, "warn", (message: unknown) => {
    warnings.push(String(message));
  });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  await isolateHome(context);
  context.after(() => deck.controller.stop());
  const input = createMicroSnapshot();
  input.slots.forEach((slot) => {
    slot.status = "idle";
    slot.selected = false;
  });
  input.slots[0]!.contextUsedPercent = 42;
  deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  const key = fakeKey("timed-out-settings");
  deck.controller.registerAgent(0, key.action);

  let started = false;
  const starting = deck.controller.start().then(() => {
    started = true;
  });
  await drain();
  assert.equal(started, false, "start waits briefly for global settings");
  assert.equal(deck.codex.refreshes, 0);
  context.mock.timers.tick(2_000);
  await starting;
  await drain();
  assert.equal(started, true);
  assert.equal(deck.codex.refreshes, 1, "Codex polling starts after the timeout");
  assert.match(key.images.at(-1)!, /data-context-used="42"/);
  assert.ok(
    warnings.some((line) => /timed out/i.test(line)),
    "the timeout is logged as a warning",
  );

  deck.controller.setAgentDisplaySettings({ showContextRings: false });
  await drain();
  assert.doesNotMatch(key.images.at(-1)!, /data-context-used/, "late settings events still apply");
});

test("startup applies a global settings response that arrives after the timeout", async (context) => {
  const deck = createDeck();
  const gate = defer<AgentDisplaySettings>();
  context.after(() => gate.resolve({}));
  context.mock.method(streamDeck.settings, "getGlobalSettings", (() => gate.promise) as never);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  await isolateHome(context);
  context.after(() => deck.controller.stop());
  deck.codex.localSnapshot = { host, snapshot: createMicroSnapshot(), observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  deck.openCode.syncDemand = async () => {};
  deck.openCode.openCodeHealth = { state: "ready", changedAt: 1 };
  deck.openCode.openCodeSlots = [
    {
      id: 0,
      sourceSlot: 0,
      taskSource: "opencode",
      host,
      threadKey: "connection\0session",
      title: "OpenCode task",
      status: "complete",
      selected: false,
      activityAt: 200,
      observedAt: Date.now(),
    },
  ];
  const key = fakeKey("late-global-settings");
  deck.controller.registerAgent(0, key.action);

  const starting = deck.controller.start();
  await drain();
  context.mock.timers.tick(2_000);
  await starting;
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Task 1");

  gate.resolve({ taskSource: "OpenCode" });
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "OpenCode task", "late settings apply without a settings event");
});

test("a newer display settings update wins over an older late global settings response", async (context) => {
  const deck = createDeck();
  const gate = defer<AgentDisplaySettings>();
  context.after(() => gate.resolve({}));
  context.mock.method(streamDeck.settings, "getGlobalSettings", (() => gate.promise) as never);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  await isolateHome(context);
  context.after(() => deck.controller.stop());
  const input = createMicroSnapshot();
  input.slots[0]!.contextUsedPercent = 42;
  deck.codex.localSnapshot = { host, snapshot: input, observedAt: Date.now() };
  deck.codex.localHealth = { state: "ready", changedAt: 1 };
  deck.openCode.syncDemand = async () => {};
  deck.openCode.openCodeHealth = { state: "ready", changedAt: 1 };
  deck.openCode.openCodeSlots = [
    {
      id: 0,
      sourceSlot: 0,
      taskSource: "opencode",
      host,
      threadKey: "connection\0session",
      title: "OpenCode task",
      status: "complete",
      selected: false,
      activityAt: 200,
      observedAt: Date.now(),
    },
  ];
  const key = fakeKey("newer-settings-win");
  deck.controller.registerAgent(0, key.action);

  const starting = deck.controller.start();
  await drain();
  context.mock.timers.tick(2_000);
  await starting;
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Task 1");
  assert.match(key.images.at(-1)!, /data-context-used="42"/);

  deck.controller.setAgentDisplaySettings({ taskSource: "Codex", showContextRings: false });
  await drain();
  assert.doesNotMatch(key.images.at(-1)!, /data-context-used/);

  gate.resolve({ taskSource: "OpenCode", showContextRings: true });
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Task 1", "older late settings are ignored");
  assert.doesNotMatch(key.images.at(-1)!, /data-context-used/, "newer ring setting stays in effect");
});

test("stopping during a stalled startup settings read cancels the timeout timer", async (context) => {
  const deck = createDeck();
  const gate = defer<AgentDisplaySettings>();
  context.after(() => gate.resolve({}));
  context.mock.method(streamDeck.settings, "getGlobalSettings", (() => gate.promise) as never);
  const warnings: string[] = [];
  context.mock.method(streamDeck.logger, "warn", (message: unknown) => {
    warnings.push(String(message));
  });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  await isolateHome(context);

  let settled = false;
  const starting = deck.controller.start().then(() => {
    settled = true;
  });
  await drain();
  assert.equal(settled, false);
  deck.controller.stop();
  await starting;
  assert.equal(settled, true, "stop releases the pending startup wait");
  context.mock.timers.tick(5_000);
  await drain();
  assert.equal(deck.codex.refreshes, 0, "cancelled startup never starts Codex");
  assert.equal(warnings.length, 0, "cancelled startup logs no timeout warning");
});

test("late Codex start cannot create an old controller poll after restart", async (context) => {
  const deck = createDeck();
  const old = defer<void>();
  context.after(() => old.resolve());
  let starts = 0;
  deck.codex.start = async () => {
    if (++starts === 1) await old.promise;
  };
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(streamDeck.settings, "getGlobalSettings", (async () => ({})) as never);
  await isolateHome(context);
  context.after(() => deck.controller.stop());
  const starting = deck.controller.start();
  await drain();
  deck.controller.stop();
  await deck.controller.start();
  await drain();
  old.resolve();
  await starting;
  context.mock.timers.tick(1_200);
  await drain();
  assert.equal(starts, 2);
  assert.equal(deck.codex.refreshes, 2, "only the fresh start and fresh clock poll Codex");
});

test("source notifications publish three T3 commits while Codex is held", async (context) => {
  const deck = createDeck();
  const old = defer<void>();
  context.after(() => old.resolve());
  deck.codex.refreshGate = old.promise;
  let changed!: () => void;
  deck.t3Code.subscribe = (listener) => {
    changed = listener;
    return () => {
      changed = () => {};
    };
  };
  deck.t3Code.health = { state: "ready", changedAt: 1 };
  await startDeck(context, deck, { settings: { taskSource: "T3 Code" }, mockTimers: true });
  const key = fakeKey("notified-t3");
  deck.controller.registerAgent(0, key.action);
  for (let revision = 1; revision <= 3; revision++) {
    deck.t3Code.slots = [
      {
        id: 0,
        sourceSlot: 0,
        taskSource: "t3code",
        host,
        threadKey: "environment\0thread",
        title: `T3 revision ${revision}`,
        status: "working",
        selected: false,
        observedAt: Date.now(),
      },
    ];
    changed();
    changed();
    await drain();
    assert.equal(keyLabel(key.images.at(-1)), `T3 revision ${revision}`);
  }
  assert.equal(deck.codex.refreshes, 1);
});

test("failed Codex start retries after 30 seconds on the controller clock while T3 keeps polling", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  context.mock.method(streamDeck.settings, "getGlobalSettings", (async () => ({})) as never);
  await isolateHome(context);
  const deck = createDeck();
  context.after(() => deck.controller.stop());
  deck.codex.localHost = undefined;
  let starts = 0;
  let active = 0;
  let maximum = 0;
  const retryGate = defer();
  context.after(() => retryGate.resolve());
  deck.codex.start = async () => {
    const attempt = ++starts;
    active++;
    maximum = Math.max(maximum, active);
    try {
      if (attempt === 1) throw new Error("temporary host identity failure");
      await retryGate.promise;
      deck.codex.localHost = host;
    } finally {
      active--;
    }
  };
  deck.codex.refresh = async () => {
    deck.codex.refreshes++;
    const next = createMicroSnapshot();
    next.slots[0]!.title = "Recovered local task";
    deck.codex.localSnapshot = { host, snapshot: next, observedAt: Date.now() };
    deck.codex.localHealth = { state: "ready", changedAt: Date.now() };
  };
  let t3Refreshes = 0;
  deck.t3Code.refresh = async () => {
    t3Refreshes++;
  };
  const syncedHosts: (typeof host | undefined)[] = [];
  deck.t3Code.syncDemand = (_source, hostIdentity) => {
    syncedHosts.push(hostIdentity);
  };

  await assert.rejects(deck.controller.start(), /temporary host identity failure/);
  await drain();
  const key = fakeKey("recovered-codex-start");
  deck.controller.registerAgent(0, key.action);
  await drain();
  assert.equal(keyLabel(key.images.at(-1)), "Connecting");
  assert.equal(starts, 1);
  assert.equal(t3Refreshes, 1, "T3 polls immediately on startup");

  for (let tick = 0; tick < 24; tick++) {
    context.mock.timers.tick(1_200);
    await drain();
  }
  assert.equal(starts, 1, "no retry before 30 seconds");
  assert.equal(t3Refreshes, 25, "T3 keeps polling every tick during backoff");
  assert.equal(keyLabel(key.images.at(-1)), "Connecting", "no local card before initialization succeeds");

  context.mock.timers.tick(1_200);
  await drain();
  assert.equal(starts, 2, "retry starts on the 30 second clock boundary");
  assert.equal(active, 1, "the retry waits on the source");
  for (let tick = 0; tick < 3; tick++) {
    context.mock.timers.tick(1_200);
    await drain();
  }
  assert.equal(starts, 2, "clock ticks do not overlap the pending retry");
  assert.equal(maximum, 1, "at most one Codex start is in flight");
  assert.equal(t3Refreshes, 29, "T3 polling continues while the retry is held");
  assert.equal(keyLabel(key.images.at(-1)), "Connecting");

  retryGate.resolve();
  await drain();
  assert.equal(deck.codex.refreshes, 1, "a successful retry resumes Codex refresh");
  assert.equal(keyLabel(key.images.at(-1)), "Recovered local task");
  assert.equal(syncedHosts.at(-1)?.hostId, host.hostId, "host-dependent demand is resynchronized");

  context.mock.timers.tick(1_200);
  await drain();
  assert.equal(deck.codex.refreshes, 2, "the existing clock keeps refreshing after recovery");
  assert.equal(starts, 2, "recovery does not start Codex again");
});

for (const stopAt of ["backoff", "retry"] as const) {
  test(`stopping during Codex start ${stopAt} cancels retries and late refresh`, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    context.mock.method(streamDeck.settings, "getGlobalSettings", (async () => ({})) as never);
    await isolateHome(context);
    const deck = createDeck();
    context.after(() => deck.controller.stop());
    let starts = 0;
    let active = 0;
    let maximum = 0;
    const retryGate = defer();
    context.after(() => retryGate.resolve());
    deck.codex.start = async () => {
      const attempt = ++starts;
      active++;
      maximum = Math.max(maximum, active);
      try {
        if (attempt === 1) throw new Error("temporary host identity failure");
        await retryGate.promise;
      } finally {
        active--;
      }
    };
    let t3Refreshes = 0;
    deck.t3Code.refresh = async () => {
      t3Refreshes++;
    };

    await assert.rejects(deck.controller.start(), /temporary host identity failure/);
    await drain();
    const key = fakeKey(`stop-codex-start-${stopAt}`);
    deck.controller.registerAgent(0, key.action);
    await drain();
    assert.equal(keyLabel(key.images.at(-1)), "Connecting");
    if (stopAt === "retry") {
      for (let tick = 0; tick < 25; tick++) {
        context.mock.timers.tick(1_200);
        await drain();
      }
      assert.equal(starts, 2);
      assert.equal(active, 1);
      assert.equal(maximum, 1);
    } else {
      context.mock.timers.tick(1_200);
      await drain();
      assert.equal(starts, 1, "the retry is still in backoff");
    }
    const t3BeforeStop = t3Refreshes;
    const imagesBeforeStop = key.images.length;
    deck.controller.stop();
    retryGate.resolve();
    await drain();
    for (let tick = 0; tick < 30; tick++) {
      context.mock.timers.tick(1_200);
      await drain();
    }
    assert.equal(starts, stopAt === "retry" ? 2 : 1, "stop prevents further Codex starts");
    assert.equal(maximum, 1, "Codex starts never overlap");
    assert.equal(deck.codex.refreshes, 0, "a stopped controller performs no late Codex refresh");
    assert.equal(t3Refreshes, t3BeforeStop, "a stopped controller performs no later T3 polls");
    assert.equal(key.images.length, imagesBeforeStop, "a stopped controller renders no recovered card");
  });
}
