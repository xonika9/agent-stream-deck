import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Duplex, PassThrough } from "node:stream";
import test from "node:test";
import { WebSocketServer } from "ws";
import { T3UsageReader, t3SshRequest } from "#t3code";

const FIXTURE_URL = new URL("./support/t3-getconfig-exit.json", import.meta.url);

async function loadSample(): Promise<unknown> {
  return JSON.parse(await readFile(FIXTURE_URL, "utf8"));
}

async function sampleFor(driver: string, usedPercent?: number): Promise<unknown> {
  const sample = (await loadSample()) as {
    exit: {
      value: { providers: Array<{ driver: string; usageLimits?: { windows: Array<{ usedPercent: number }> } }> };
    };
  };
  const copy = structuredClone(sample);
  copy.exit.value.providers = copy.exit.value.providers.filter((provider) => provider.driver === driver);
  if (usedPercent !== undefined) copy.exit.value.providers[0]!.usageLimits!.windows[0]!.usedPercent = usedPercent;
  return copy;
}

type TicketMode = "ok" | "unauthorized" | "hang" | "redirect" | "padded" | "held";
type WsMode =
  | "sample"
  | "ping-then-sample"
  | "ws-ping-fragmented"
  | "error-exit"
  | "malformed-exit"
  | "hang"
  | "oversize"
  | "delayed"
  | "unavailable"
  | "malformed-provider"
  | "empty-windows"
  | "unknown-driver"
  | "prototype-driver";

type UsageServer = {
  origin: string;
  state: {
    ticketMode: TicketMode;
    ticketSize: number;
    wsMode: WsMode;
    ticketRequests: number;
    configRequests: number;
    pongs: number;
    wsPongs: string[];
    authorizations: string[];
    wsTickets: string[];
    wsClosed: number;
    redirectHits: number;
    heldTickets: Array<() => void>;
  };
  close: () => Promise<void>;
};

async function startUsageServer(sample: unknown): Promise<UsageServer> {
  const state = {
    ticketMode: "ok" as TicketMode,
    ticketSize: 0,
    wsMode: "sample" as WsMode,
    ticketRequests: 0,
    configRequests: 0,
    pongs: 0,
    wsPongs: [] as string[],
    authorizations: [] as string[],
    wsTickets: [] as string[],
    wsClosed: 0,
    redirectHits: 0,
    heldTickets: [] as Array<() => void>,
  };
  const redirectTarget = createServer((_req, res) => {
    state.redirectHits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => redirectTarget.listen(0, "127.0.0.1", resolve));
  const redirectAddress = redirectTarget.address();
  assert.ok(redirectAddress && typeof redirectAddress !== "string");
  const redirectOrigin = `http://127.0.0.1:${redirectAddress.port}`;
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/auth/websocket-ticket") {
      state.ticketRequests++;
      state.authorizations.push(String(req.headers.authorization ?? ""));
      if (state.ticketMode === "unauthorized") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end("{}");
      } else if (state.ticketMode === "redirect") {
        res.writeHead(302, { location: `${redirectOrigin}/elsewhere` });
        res.end();
      } else if (state.ticketMode === "hang") {
      } else if (state.ticketMode === "padded") {
        const base = Buffer.from(
          JSON.stringify({ ticket: "fixture-ticket", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
        );
        const body = Buffer.concat([base, Buffer.alloc(state.ticketSize - base.length, 0x20)]);
        res.writeHead(200, { "content-type": "application/json" });
        res.write(body.subarray(0, 1024));
        setImmediate(() => res.end(body.subarray(1024)));
      } else if (state.ticketMode === "held") {
        state.heldTickets.push(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ticket: "fixture-ticket", expiresAt: new Date(Date.now() + 60_000).toISOString() }));
        });
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ticket: "fixture-ticket", expiresAt: new Date(Date.now() + 60_000).toISOString() }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const wss = new WebSocketServer({ server });
  const unavailableExit = {
    _tag: "Exit",
    requestId: "1",
    exit: {
      _tag: "Success",
      value: {
        providers: [
          {
            driver: "codex",
            instanceId: "codex",
            usageLimits: {
              checkedAt: "2026-11-13T01:39:13.318Z",
              windows: [
                {
                  id: "primary",
                  kind: "session",
                  label: "Session",
                  usedPercent: 13,
                  resetsAt: "2026-11-13T06:22:20.000Z",
                  windowDurationMins: 300,
                },
              ],
              unavailable: { reason: "paused", message: "Private detail" },
            },
          },
        ],
      },
    },
  };
  const singleProviderExit = (provider: unknown) => ({
    _tag: "Exit",
    requestId: "1",
    exit: { _tag: "Success", value: { providers: [provider] } },
  });
  const goodCodexProvider = {
    driver: "codex",
    instanceId: "codex",
    usageLimits: {
      checkedAt: "2026-11-13T01:39:13.318Z",
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 13,
          resetsAt: "2026-11-13T06:22:20.000Z",
          windowDurationMins: 300,
        },
      ],
    },
  };
  const exitFrame = () => {
    if (state.wsMode === "error-exit") return { _tag: "Exit", requestId: "1", exit: { _tag: "Failure" } };
    if (state.wsMode === "malformed-exit")
      return { _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { providers: "nope" } } };
    if (state.wsMode === "unavailable") return unavailableExit;
    if (state.wsMode === "malformed-provider")
      return singleProviderExit({
        driver: "codex",
        instanceId: "codex",
        usageLimits: { checkedAt: "2026-11-13T01:39:13.318Z", windows: "invalid" },
      });
    if (state.wsMode === "empty-windows")
      return singleProviderExit({
        driver: "codex",
        instanceId: "codex",
        usageLimits: { checkedAt: "2026-11-13T01:39:13.318Z", windows: [] },
      });
    if (state.wsMode === "unknown-driver")
      return {
        _tag: "Exit",
        requestId: "1",
        exit: {
          _tag: "Success",
          value: {
            providers: [
              goodCodexProvider,
              {
                driver: "mystery",
                instanceId: "mystery",
                usageLimits: { checkedAt: "2026-11-13T01:39:13.318Z", windows: "invalid" },
              },
            ],
          },
        },
      };
    if (state.wsMode === "prototype-driver")
      return {
        _tag: "Exit",
        requestId: "1",
        exit: {
          _tag: "Success",
          value: {
            providers: ["constructor", "toString", "__proto__"].map((driver) => ({
              driver,
              instanceId: driver,
              usageLimits: { checkedAt: "2026-11-13T01:39:13.318Z", windows: "invalid" },
            })),
          },
        },
      };
    return structuredClone(sample);
  };
  wss.on("connection", (socket, req) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    state.wsTickets.push(url.searchParams.get("wsTicket") ?? "");
    const wsPingPayload = Buffer.from("01027f80ff", "hex");
    let pendingFragment: string | undefined;
    let pendingExitAfterPong: (() => void) | undefined;
    socket.on("close", () => {
      state.wsClosed++;
    });
    socket.on("pong", (data) => {
      state.wsPongs.push(Buffer.from(data).toString("hex"));
      if (pendingFragment !== undefined && Buffer.from(data).equals(wsPingPayload)) {
        const lastFragment = pendingFragment;
        pendingFragment = undefined;
        if (socket.readyState === socket.OPEN) socket.send(lastFragment, { fin: true });
      }
    });
    socket.on("message", (raw) => {
      let frame: { _tag?: string; tag?: string } | undefined;
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (frame?._tag === "Pong") {
        state.pongs++;
        const send = pendingExitAfterPong;
        pendingExitAfterPong = undefined;
        send?.();
        return;
      }
      if (frame?.tag !== "server.getConfig") return;
      state.configRequests++;
      const sendExit = () => {
        if (socket.readyState === socket.OPEN) {
          if (state.wsMode === "oversize") socket.send(`{"_tag":"Exit","x":"${"x".repeat(8 * 1024 * 1024 + 8)}"}`);
          else socket.send(JSON.stringify(exitFrame()));
        }
      };
      if (state.wsMode === "ping-then-sample" && socket.readyState === socket.OPEN) {
        pendingExitAfterPong = sendExit;
        socket.send(JSON.stringify({ _tag: "Ping" }));
      } else if (state.wsMode === "ws-ping-fragmented" && socket.readyState === socket.OPEN) {
        const text = JSON.stringify(exitFrame());
        const cut = Math.floor(text.length / 2);
        socket.send(text.slice(0, cut), { fin: false });
        pendingFragment = text.slice(cut);
        socket.ping(wsPingPayload);
      } else if (state.wsMode === "delayed") {
        setTimeout(sendExit, 250);
      } else if (state.wsMode !== "hang") {
        sendExit();
      }
    });
  });
  return {
    origin: `http://127.0.0.1:${address.port}`,
    state,
    close: async () => {
      wss.close();
      server.closeAllConnections();
      redirectTarget.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => redirectTarget.close(() => resolve()));
    },
  };
}

async function writeConnection(root: string, origin: string): Promise<{ configPath: string; runtimePath: string }> {
  const configPath = join(root, "t3code.json");
  const runtimePath = join(root, "runtime.json");
  await writeFile(configPath, JSON.stringify({ origin, token: "fixture-token" }), { mode: 0o600 });
  await writeFile(runtimePath, JSON.stringify({ version: 1, pid: process.pid, origin }));
  return { configPath, runtimePath };
}

/** Waits for an observable marker without fixed sleeps or real timers. */
async function waitForMarker(check: () => void): Promise<void> {
  for (let turn = 0; turn < 5_000; turn++) {
    try {
      check();
      return;
    } catch {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  check();
}

async function writeRemoteEnvironment(
  root: string,
  name: string,
  origin: string,
  environmentId: string,
): Promise<string> {
  const home = join(root, name);
  const remoteRoot = join(home, ".t3", "userdata");
  await mkdir(remoteRoot, { recursive: true });
  await writeFile(join(remoteRoot, "server-runtime.json"), JSON.stringify({ version: 1, pid: process.pid, origin }));
  await writeFile(join(remoteRoot, "environment-id"), environmentId);
  return home;
}

async function timeoutLocalPoll(reader: T3UsageReader, usage: UsageServer): Promise<void> {
  const tickets = usage.state.wsTickets.length;
  const closed = usage.state.wsClosed;
  const realSetTimeout = globalThis.setTimeout;
  let deadline: { timer: NodeJS.Timeout; fire: () => void } | undefined;
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (!deadline && typeof delay === "number" && delay >= 1_000 && delay <= 10_000) {
      const timer = realSetTimeout(() => undefined, 600_000);
      deadline = { timer, fire: () => callback(...args) };
      return timer;
    }
    return realSetTimeout(callback as () => void, delay, ...args);
  }) as typeof setTimeout;
  const pending = reader.refresh();
  try {
    await waitForMarker(() =>
      assert.equal(usage.state.wsTickets.length, tickets + 1, "the reader must reach the local server"),
    );
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.ok(deadline, "the reader must schedule its request deadline");
  clearTimeout(deadline.timer);
  deadline.fire();
  await pending;
  await waitForMarker(() => assert.equal(usage.state.wsClosed, closed + 1, "the timed-out socket must be released"));
}

function secretFree(logs: string[]): void {
  for (const line of logs)
    assert.equal(
      /fixture-token|fixture-ticket|127\.0\.0\.1/u.test(line),
      false,
      `log must not carry secrets or addresses: ${line}`,
    );
}

test("T3 usage reader normalizes the sample windows per provider", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async () => {
  const sample = await loadSample();
  const usage = await startUsageServer(sample);
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, usage.origin);
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    usage.state.wsMode = "ping-then-sample";
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    assert.deepEqual(logs, []);
    assert.equal(usage.state.ticketRequests, 1);
    assert.equal(usage.state.configRequests, 1);
    assert.equal(usage.state.pongs, 1);
    assert.deepEqual(usage.state.authorizations, ["Bearer fixture-token"]);
    assert.ok(usage.state.wsTickets.every((ticket) => ticket === "fixture-ticket"));
    assert.deepEqual(reader.snapshots["t3-codex"], {
      windows: [
        {
          id: "primary",
          kind: "five-hour",
          usedPercent: 13,
          remainingPercent: 87,
          windowDurationMins: 300,
          resetsAt: Date.parse("2026-11-13T06:22:20.000Z"),
        },
        {
          id: "secondary",
          kind: "weekly",
          usedPercent: 95,
          remainingPercent: 5,
          windowDurationMins: 10080,
          resetsAt: Date.parse("2026-11-18T08:49:27.000Z"),
        },
      ],
      observedAt: Date.parse("2026-11-13T01:39:13.318Z"),
      resetCreditsAvailable: 3,
      resetCreditsApplicable: null,
    });
    assert.deepEqual(reader.snapshots["t3-claude"], {
      windows: [
        {
          id: "five_hour",
          kind: "five-hour",
          usedPercent: 7,
          remainingPercent: 93,
          windowDurationMins: 300,
          resetsAt: Date.parse("2026-11-13T05:50:00.179Z"),
        },
        {
          id: "seven_day",
          kind: "weekly",
          usedPercent: 2,
          remainingPercent: 98,
          windowDurationMins: 10080,
          resetsAt: Date.parse("2026-11-17T16:00:00.179Z"),
        },
        {
          id: "seven_day_fable",
          kind: "weekly-fable",
          usedPercent: 2,
          remainingPercent: 98,
          windowDurationMins: 10080,
          resetsAt: Date.parse("2026-11-17T16:00:00.179Z"),
        },
      ],
      observedAt: Date.parse("2026-11-13T01:38:11.034Z"),
      resetCreditsAvailable: null,
      resetCreditsApplicable: null,
    });
    assert.deepEqual(reader.snapshots["t3-opencode"], {
      windows: [
        {
          id: "go_rolling",
          kind: "five-hour",
          usedPercent: 1,
          remainingPercent: 99,
          windowDurationMins: 300,
          resetsAt: Date.parse("2026-11-13T06:14:49.000Z"),
        },
        {
          id: "go_weekly",
          kind: "weekly",
          usedPercent: 19,
          remainingPercent: 81,
          windowDurationMins: 10080,
          resetsAt: Date.parse("2026-11-16T00:00:00.000Z"),
        },
        {
          id: "go_monthly",
          kind: "monthly",
          usedPercent: 9,
          remainingPercent: 91,
          windowDurationMins: null,
          resetsAt: Date.parse("2026-12-11T23:45:33.000Z"),
        },
      ],
      observedAt: Date.parse("2026-11-13T01:33:49.195Z"),
      resetCreditsAvailable: null,
      resetCreditsApplicable: null,
    });
    // Antigravity: Gemini keeps the plain kinds, the shared Claude & GPT quota gets its own, other Gemini families are dropped.
    assert.deepEqual(reader.snapshots["t3-antigravity"], {
      windows: [
        {
          id: "gemini-5h",
          kind: "five-hour",
          usedPercent: 12,
          remainingPercent: 88,
          windowDurationMins: 300,
          resetsAt: Date.parse("2026-11-13T05:10:00.000Z"),
        },
        {
          id: "3p-5h",
          kind: "five-hour-shared",
          usedPercent: 40,
          remainingPercent: 60,
          windowDurationMins: 300,
          resetsAt: Date.parse("2026-11-13T04:30:00.000Z"),
        },
        {
          id: "gemini-weekly",
          kind: "weekly",
          usedPercent: 33,
          remainingPercent: 67,
          windowDurationMins: 10080,
          resetsAt: Date.parse("2026-11-18T00:00:00.000Z"),
        },
        {
          id: "3p-weekly",
          kind: "weekly-shared",
          usedPercent: 50,
          remainingPercent: 50,
          windowDurationMins: 10080,
          resetsAt: Date.parse("2026-11-19T00:00:00.000Z"),
        },
      ],
      observedAt: Date.parse("2026-11-13T01:36:02.410Z"),
      resetCreditsAvailable: null,
      resetCreditsApplicable: null,
    });
    await reader.refresh();
    assert.equal(usage.state.ticketRequests, 2, "every poll uses a new ticket");
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader answers WebSocket Ping frames without disturbing fragmented messages", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  const remote = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-ws-ping-"));
  const remoteHome = join(root, "remote-home");
  try {
    remote.state.wsMode = "ws-ping-fragmented";
    const remoteRoot = join(remoteHome, ".t3", "userdata");
    await mkdir(remoteRoot, { recursive: true });
    await writeFile(
      join(remoteRoot, "server-runtime.json"),
      JSON.stringify({ version: 1, pid: process.pid, origin: remote.origin }),
    );
    await writeFile(join(remoteRoot, "environment-id"), "fixture-environment");
    const spawn = childProcess.spawn;
    context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
      assert.equal(command, "/usr/bin/ssh");
      assert.equal(args.includes("fixture-token"), false);
      return spawn("/bin/sh", ["-c", args.at(-1)!], {
        ...options,
        env: { ...process.env, HOME: remoteHome },
        stdio: ["pipe", "pipe", "ignore"],
      });
    });
    syncBuiltinESMExports();

    const connection = { host: "fixture-host", environmentId: "fixture-environment", token: "fixture-token" };
    const compact = await t3SshRequest("fixture-host", { ...connection, usage: true }, new AbortController().signal);
    assert.equal(remote.state.configRequests, 1);
    assert.deepEqual(remote.state.wsPongs, ["01027f80ff"]);
    assert.deepEqual(compact, {
      providers: [
        {
          driver: "codex",
          usageLimits: {
            checkedAt: "2026-11-13T01:39:13.318Z",
            windows: [
              {
                id: "primary",
                kind: "session",
                usedPercent: 13,
                windowDurationMins: 300,
                resetsAt: "2026-11-13T06:22:20.000Z",
              },
              {
                id: "secondary",
                kind: "weekly",
                usedPercent: 95,
                windowDurationMins: 10080,
                resetsAt: "2026-11-18T08:49:27.000Z",
              },
            ],
            resetCredits: { availableCount: 3, applicableCount: null },
          },
        },
        {
          driver: "claudeAgent",
          usageLimits: {
            checkedAt: "2026-11-13T01:38:11.034Z",
            windows: [
              {
                id: "five_hour",
                kind: "session",
                usedPercent: 7,
                windowDurationMins: 300,
                resetsAt: "2026-11-13T05:50:00.179Z",
              },
              {
                id: "seven_day",
                kind: "weekly",
                usedPercent: 2,
                windowDurationMins: 10080,
                resetsAt: "2026-11-17T16:00:00.179Z",
              },
              {
                id: "seven_day_fable",
                kind: "weekly",
                usedPercent: 2,
                windowDurationMins: 10080,
                resetsAt: "2026-11-17T16:00:00.179Z",
              },
            ],
          },
        },
        {
          driver: "opencode",
          usageLimits: {
            checkedAt: "2026-11-13T01:33:49.195Z",
            windows: [
              {
                id: "go_rolling",
                kind: "session",
                usedPercent: 1,
                windowDurationMins: 300,
                resetsAt: "2026-11-13T06:14:49.000Z",
              },
              {
                id: "go_weekly",
                kind: "weekly",
                usedPercent: 19,
                windowDurationMins: 10080,
                resetsAt: "2026-11-16T00:00:00.000Z",
              },
              {
                id: "go_monthly",
                kind: "monthly",
                usedPercent: 9,
                resetsAt: "2026-12-11T23:45:33.000Z",
              },
            ],
          },
        },
        {
          driver: "antigravity",
          usageLimits: {
            checkedAt: "2026-11-13T01:36:02.410Z",
            windows: [
              {
                id: "gemini-5h",
                kind: "session",
                usedPercent: 12,
                windowDurationMins: 300,
                resetsAt: "2026-11-13T05:10:00.000Z",
              },
              {
                id: "3p-5h",
                kind: "session",
                usedPercent: 40,
                windowDurationMins: 300,
                resetsAt: "2026-11-13T04:30:00.000Z",
              },
              {
                id: "gemini-argon-5h",
                kind: "session",
                usedPercent: 70,
                windowDurationMins: 300,
                resetsAt: "2026-11-13T04:00:00.000Z",
              },
              {
                id: "gemini-weekly",
                kind: "weekly",
                usedPercent: 33,
                windowDurationMins: 10080,
                resetsAt: "2026-11-18T00:00:00.000Z",
              },
              {
                id: "3p-weekly",
                kind: "weekly",
                usedPercent: 50,
                windowDurationMins: 10080,
                resetsAt: "2026-11-19T00:00:00.000Z",
              },
            ],
          },
        },
      ],
    });
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await remote.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader goes offline when the ticket is rejected", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async () => {
  const usage = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-cred-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, usage.origin);
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    usage.state.ticketMode = "unauthorized";
    await reader.refresh();
    assert.equal(reader.health.state, "offline");
    assert.deepEqual(reader.snapshots, {});
    assert.deepEqual(logs, [
      "T3 usage connection unavailable: credential rejected; reconnect with npm run connect:t3.",
    ]);
    await reader.refresh();
    assert.equal(logs.length, 1, "each failure is logged once");
    secretFree(logs);
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader keeps the previous snapshot on timeout", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async () => {
  const usage = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-timeout-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, usage.origin);
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    const kept = reader.snapshots;
    usage.state.wsMode = "hang";
    await timeoutLocalPoll(reader, usage);
    assert.equal(reader.health.state, "degraded");
    assert.equal(reader.snapshots, kept, "the last good snapshot is retained");
    assert.deepEqual(logs, ["T3 usage connection unavailable: request timed out."]);
    secretFree(logs);
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader rejects an oversized response without parsing", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async () => {
  const usage = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-huge-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, usage.origin);
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    const kept = reader.snapshots;
    usage.state.wsMode = "oversize";
    await reader.refresh();
    assert.equal(reader.health.state, "degraded");
    assert.equal(reader.snapshots, kept);
    assert.deepEqual(logs, ["T3 usage connection unavailable: response is unsupported or too large."]);
    secretFree(logs);
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader degrades on a failed or malformed Exit", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async () => {
  const usage = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-exit-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, usage.origin);
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    usage.state.wsMode = "error-exit";
    await reader.refresh();
    assert.equal(reader.health.state, "degraded");
    assert.deepEqual(reader.snapshots, {});
    usage.state.wsMode = "malformed-exit";
    await reader.refresh();
    assert.equal(reader.health.state, "degraded");
    assert.deepEqual(logs, ["T3 usage connection unavailable: response is unsupported or too large."]);
    secretFree(logs);
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader refuses a non-loopback origin without a network request", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async () => {
  const usage = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-origin-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, "http://192.0.2.1:3773");
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    await reader.refresh();
    assert.equal(reader.health.state, "offline");
    assert.deepEqual(reader.snapshots, {});
    assert.equal(usage.state.ticketRequests, 0);
    secretFree(logs);
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader does not follow a ticket redirect", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async () => {
  const usage = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-redirect-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, usage.origin);
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    usage.state.ticketMode = "redirect";
    await reader.refresh();
    assert.equal(reader.health.state, "degraded");
    assert.deepEqual(reader.snapshots, {});
    assert.equal(usage.state.redirectHits, 0, "the ticket request must not be redirected");
    secretFree(logs);
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader bounds chunked ticket replies at 16 KiB", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async () => {
  const usage = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-ticket-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, usage.origin);
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    usage.state.ticketMode = "padded";
    usage.state.ticketSize = 16_384;
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    assert.equal(usage.state.ticketRequests, 1);
    assert.equal(usage.state.wsTickets.length, 1, "an in-budget reply reaches the socket upgrade");
    assert.deepEqual(logs, []);

    usage.state.ticketSize = 16_385;
    await reader.refresh();
    assert.equal(reader.health.state, "degraded");
    assert.equal(usage.state.ticketRequests, 2);
    assert.equal(usage.state.wsTickets.length, 1, "an over-budget reply never reaches the socket upgrade");
    assert.deepEqual(logs, ["T3 usage connection unavailable: response is unsupported or too large."]);
    secretFree(logs);
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader coalesces a poll while one is pending", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async () => {
  const usage = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-flight-"));
  try {
    const { configPath, runtimePath } = await writeConnection(root, usage.origin);
    const reader = new T3UsageReader(() => {}, { configPath, runtimePath });
    usage.state.wsMode = "delayed";
    await Promise.all([reader.refresh(), reader.refresh()]);
    assert.equal(reader.health.state, "ready");
    assert.equal(usage.state.ticketRequests, 1, "a pending poll must not start a second request");
    assert.equal(usage.state.configRequests, 1);
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader applies the saved SSH entry limit, first-valid uniqueness and per-entry validation", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  const local = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-admission-"));
  const logs: string[] = [];
  const calls: { host: string; environmentId: string }[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, local.origin);
    const connection = (host: string, environmentId: string) => ({ host, environmentId, token: "fixture-token" });
    context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
      assert.equal(command, "/usr/bin/ssh");
      const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; kill: () => void };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.kill = () => {};
      child.stdin.on("finish", () => {
        const input = JSON.parse(child.stdin.read().toString()) as { host: string; environmentId: string };
        calls.push({ host: args.at(-2)!, environmentId: input.environmentId });
        child.stdout.end(
          JSON.stringify({
            providers: [
              {
                driver: "codex",
                usageLimits: {
                  checkedAt: "2026-11-13T01:39:13.318Z",
                  windows: [{ id: "primary", kind: "session", usedPercent: 13, windowDurationMins: 300 }],
                },
              },
            ],
          }),
        );
        child.emit("close", 0);
      });
      options.signal.addEventListener("abort", () => child.emit("error", new Error("aborted")));
      return child;
    });
    syncBuiltinESMExports();
    const poll = async (sshConnections: unknown[]) => {
      await writeFile(configPath, JSON.stringify({ origin: local.origin, token: "fixture-token", sshConnections }), {
        mode: 0o600,
      });
      calls.length = 0;
      const localBefore = local.state.ticketRequests;
      const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
      await reader.refresh();
      assert.equal(local.state.ticketRequests, localBefore + 1, "local usage polling continues");
      assert.equal(reader.health.state, "ready");
      return [...calls];
    };

    const excess = await poll(
      Array.from({ length: 9 }, (_, index) => connection(`fixture-${index}`, `remote-${index}`)),
    );
    assert.deepEqual(excess, [], "nine saved entries admit no SSH environment");

    const duplicates = await poll([
      connection("first-host", "remote"),
      connection("duplicate-host", "remote"),
      connection("other-host", "other"),
    ]);
    assert.deepEqual(
      duplicates.sort((a, b) => a.host.localeCompare(b.host)),
      [
        { host: "first-host", environmentId: "remote" },
        { host: "other-host", environmentId: "other" },
      ],
    );

    const mixed = await poll([
      connection("-invalid", "remote"),
      connection("first-host", "remote"),
      connection("duplicate-host", "remote"),
      connection("other-host", "other"),
    ]);
    assert.deepEqual(
      mixed.sort((a, b) => a.host.localeCompare(b.host)),
      [
        { host: "first-host", environmentId: "remote" },
        { host: "other-host", environmentId: "other" },
      ],
    );
    assert.equal(
      logs.some((line) => /fixture-|duplicate-host|first-host|other-host|-invalid|fixture-token/u.test(line)),
      false,
      "saved SSH aliases and credentials never reach logs",
    );
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await local.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader treats a malformed known provider as invalid and ages out the last value", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const usage = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-malformed-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, usage.origin);
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    const kept = structuredClone(reader.snapshots);
    usage.state.wsMode = "malformed-provider";
    await reader.refresh();
    assert.equal(reader.health.state, "degraded");
    assert.deepEqual(reader.snapshots, kept, "the last valid snapshots are retained");
    assert.deepEqual(logs, ["T3 usage connection unavailable: response is unsupported or too large."]);
    context.mock.timers.tick(5 * 60_000 + 1_000);
    await reader.refresh();
    assert.equal(reader.health.state, "degraded");
    assert.deepEqual(reader.snapshots, {}, "stale snapshots clear once the last good poll ages out");
    secretFree(logs);
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader keeps valid empty, unavailable, and extra unknown provider results", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async () => {
  const usage = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-authoritative-"));
  try {
    const { configPath, runtimePath } = await writeConnection(root, usage.origin);
    const reader = new T3UsageReader(() => {}, { configPath, runtimePath });
    await reader.refresh();
    assert.equal(reader.snapshots["t3-codex"]?.windows.length, 2);
    usage.state.wsMode = "empty-windows";
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    const empty = reader.snapshots["t3-codex"];
    assert.deepEqual(empty?.windows, [], "valid empty windows clear immediately");
    assert.equal(reader.snapshots["t3-claude"], undefined);
    usage.state.wsMode = "sample";
    await reader.refresh();
    assert.equal(reader.snapshots["t3-codex"]?.windows.length, 2);
    usage.state.wsMode = "unavailable";
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    const unavailable = reader.snapshots["t3-codex"];
    assert.deepEqual(unavailable, {
      windows: [],
      observedAt: Date.parse("2026-11-13T01:39:13.318Z"),
      resetCreditsAvailable: null,
      resetCreditsApplicable: null,
    });
    usage.state.wsMode = "sample";
    await reader.refresh();
    assert.equal(reader.snapshots["t3-codex"]?.windows.length, 2);
    usage.state.wsMode = "unknown-driver";
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    assert.deepEqual(
      reader.snapshots["t3-codex"]?.windows.map((window) => [window.id, window.usedPercent]),
      [["primary", 13]],
      "an extra unknown driver leaves the known result intact",
    );
    assert.equal("t3-mystery" in reader.snapshots, false);
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader treats a malformed known provider from the SSH reader as invalid and ages it out", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const local = await startUsageServer(await loadSample());
  const remote = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-ssh-malformed-"));
  const remoteHome = join(root, "remote-home");
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, local.origin);
    const connection = { host: "fixture-host", environmentId: "fixture-environment", token: "fixture-token" };
    await writeFile(
      configPath,
      JSON.stringify({ origin: local.origin, token: "fixture-token", sshConnections: [connection] }),
      { mode: 0o600 },
    );
    const remoteRoot = join(remoteHome, ".t3", "userdata");
    await mkdir(remoteRoot, { recursive: true });
    await writeFile(
      join(remoteRoot, "server-runtime.json"),
      JSON.stringify({ version: 1, pid: process.pid, origin: remote.origin }),
    );
    await writeFile(join(remoteRoot, "environment-id"), "fixture-environment");
    const spawn = childProcess.spawn;
    context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
      assert.equal(command, "/usr/bin/ssh");
      return spawn("/bin/sh", ["-c", args.at(-1)!], {
        ...options,
        env: { ...process.env, HOME: remoteHome },
        stdio: ["pipe", "pipe", "ignore"],
      });
    });
    syncBuiltinESMExports();

    await rm(runtimePath);
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    assert.equal(reader.snapshots["t3-codex"]?.windows.length, 2);

    remote.state.wsMode = "malformed-provider";
    const compact = await t3SshRequest("fixture-host", { ...connection, usage: true }, new AbortController().signal);
    assert.doesNotMatch(JSON.stringify(compact), /instanceId|label|cursor/u, "only usage fields leave the SSH host");
    await reader.refresh();
    assert.equal(reader.snapshots["t3-codex"]?.windows.length, 2, "the last remote value is retained");
    context.mock.timers.tick(5 * 60_000 + 1_000);
    await reader.refresh();
    assert.deepEqual(reader.snapshots, {}, "stale remote snapshots clear once the last good poll ages out");
    assert.ok(logs.includes("T3 usage over SSH unavailable: request or remote T3 server failed."));
    secretFree(logs);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await local.close();
    await remote.close();
    await rm(root, { recursive: true, force: true });
  }
});

type FakeSshChild = EventEmitter & { stdin: PassThrough; stdout: PassThrough; kill: () => void };

async function drainTurns(): Promise<void> {
  for (let turn = 0; turn < 8; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
}

for (const stage of ["ticket", "socket", "ssh"] as const) {
  test(`T3 usage reader stop cancels a pending ${stage} wait without publishing and allows a later poll`, {
    skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
  }, async (context) => {
    const usage = await startUsageServer(await loadSample());
    const root = await mkdtemp(join(tmpdir(), `deck-t3-usage-stop-${stage}-`));
    const logs: string[] = [];
    try {
      const { configPath, runtimePath } = await writeConnection(root, usage.origin);
      const connection = { host: "fixture-host", environmentId: "fixture-environment", token: "fixture-token" };
      if (stage === "ssh") {
        await writeFile(
          configPath,
          JSON.stringify({ origin: usage.origin, token: "fixture-token", sshConnections: [connection] }),
          { mode: 0o600 },
        );
      }
      const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
      if (stage === "ssh") {
        usage.state.ticketMode = "unauthorized";
        const children: FakeSshChild[] = [];
        const signals: AbortSignal[] = [];
        context.mock.method(
          childProcess,
          "spawn",
          (command: string, args: string[], options: { signal: AbortSignal }) => {
            assert.equal(command, "/usr/bin/ssh");
            assert.equal(args.includes("fixture-token"), false);
            const child = new EventEmitter() as FakeSshChild;
            child.stdin = new PassThrough();
            child.stdout = new PassThrough();
            child.kill = () => {};
            signals.push(options.signal);
            children.push(child);
            if (children.length > 1) {
              child.stdin.on("finish", () => {
                child.stdout.end(
                  JSON.stringify({
                    providers: [
                      {
                        driver: "codex",
                        usageLimits: {
                          checkedAt: "2026-11-13T01:39:13.318Z",
                          windows: [
                            {
                              id: "primary",
                              kind: "session",
                              usedPercent: 55,
                              windowDurationMins: 300,
                            },
                          ],
                        },
                      },
                    ],
                  }),
                );
                child.emit("close", 0);
              });
            }
            return child;
          },
        );
        syncBuiltinESMExports();
        const pending = reader.refresh();
        await waitForMarker(() => assert.equal(children.length, 1, "the reader must reach SSH"));
        assert.equal(signals[0]!.aborted, false);
        reader.stop();
        await pending;
        assert.equal(signals[0]!.aborted, true, "stop must abort the pending SSH request");
        children[0]!.stdout.end(
          JSON.stringify({
            providers: [
              {
                driver: "codex",
                usageLimits: {
                  checkedAt: "2026-11-13T01:39:13.318Z",
                  windows: [{ id: "primary", kind: "session", usedPercent: 77, windowDurationMins: 300 }],
                },
              },
            ],
          }),
        );
        children[0]!.emit("close", 0);
        await drainTurns();
        assert.equal(reader.health.state, "connecting");
        assert.deepEqual(reader.snapshots, {});
        assert.deepEqual(logs, []);
        usage.state.ticketMode = "ok";
        usage.state.wsMode = "sample";
        await reader.refresh();
        assert.equal(children.length, 2);
        assert.equal(reader.health.state, "ready");
        assert.equal(reader.snapshots["t3-codex"]?.windows[0]?.usedPercent, 13);
      } else if (stage === "ticket") {
        usage.state.ticketMode = "held";
        const pending = reader.refresh();
        await waitForMarker(() => assert.equal(usage.state.ticketRequests, 1, "the reader must reach the ticket"));
        reader.stop();
        await pending;
        usage.state.heldTickets.shift()?.();
        await drainTurns();
        assert.equal(reader.health.state, "connecting");
        assert.deepEqual(reader.snapshots, {});
        assert.deepEqual(logs, []);
        usage.state.ticketMode = "ok";
        await reader.refresh();
        assert.equal(reader.health.state, "ready");
        assert.equal(usage.state.ticketRequests, 2);
        assert.equal(reader.snapshots["t3-codex"]?.windows[0]?.usedPercent, 13);
      } else {
        usage.state.wsMode = "hang";
        const pending = reader.refresh();
        await waitForMarker(() => assert.equal(usage.state.wsTickets.length, 1, "the reader must reach the socket"));
        reader.stop();
        await pending;
        await waitForMarker(() => assert.equal(usage.state.wsClosed, 1, "the cancelled socket must be released"));
        assert.equal(reader.health.state, "connecting");
        assert.deepEqual(reader.snapshots, {});
        assert.deepEqual(logs, []);
        usage.state.wsMode = "sample";
        await reader.refresh();
        assert.equal(reader.health.state, "ready");
        assert.equal(usage.state.wsTickets.length, 2);
        assert.equal(reader.snapshots["t3-codex"]?.windows[0]?.usedPercent, 13);
      }
      secretFree(logs);
    } finally {
      if (stage === "ssh") {
        context.mock.restoreAll();
        syncBuiltinESMExports();
      }
      await usage.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("T3 usage reader fills providers the local server reports without windows from a saved SSH environment", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  const local = await startUsageServer(await loadSample());
  const remote = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-ssh-"));
  const remoteHome = join(root, "remote-home");
  const logs: string[] = [];
  try {
    local.state.wsMode = "unavailable";
    const { configPath, runtimePath } = await writeConnection(root, local.origin);
    const connection = { host: "fixture-host", environmentId: "fixture-environment", token: "fixture-token" };
    await writeFile(
      configPath,
      JSON.stringify({ origin: local.origin, token: "fixture-token", sshConnections: [connection] }),
      { mode: 0o600 },
    );
    const remoteRoot = join(remoteHome, ".t3", "userdata");
    await mkdir(remoteRoot, { recursive: true });
    await writeFile(
      join(remoteRoot, "server-runtime.json"),
      JSON.stringify({ version: 1, pid: process.pid, origin: remote.origin }),
    );
    await writeFile(join(remoteRoot, "environment-id"), "fixture-environment");
    const spawn = childProcess.spawn;
    context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
      assert.equal(command, "/usr/bin/ssh");
      assert.equal(args.includes("fixture-token"), false);
      // Execute the actual remote program against an isolated runtime and T3 fixture server.
      return spawn("/bin/sh", ["-c", args.at(-1)!], {
        ...options,
        env: { ...process.env, HOME: remoteHome },
        stdio: ["pipe", "pipe", "ignore"],
      });
    });
    syncBuiltinESMExports();

    const compact = await t3SshRequest("fixture-host", { ...connection, usage: true }, new AbortController().signal);
    assert.doesNotMatch(JSON.stringify(compact), /instanceId|label|cursor/u, "only usage fields leave the SSH host");

    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    assert.equal(remote.state.configRequests, 2);
    // The local server reports Codex as unavailable, so its windows come from the SSH environment.
    assert.deepEqual(
      reader.snapshots["t3-codex"]?.windows.map((window) => [window.id, window.usedPercent]),
      [
        ["primary", 13],
        ["secondary", 95],
      ],
    );
    assert.deepEqual(
      reader.snapshots["t3-antigravity"]?.windows.map((window) => [window.id, window.kind]),
      [
        ["gemini-5h", "five-hour"],
        ["3p-5h", "five-hour-shared"],
        ["gemini-weekly", "weekly"],
        ["3p-weekly", "weekly-shared"],
      ],
    );

    // With the local server gone, the SSH environment alone keeps the keys ready.
    await rm(runtimePath);
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    assert.equal(reader.snapshots["t3-claude"]?.windows.length, 3);
    assert.deepEqual(logs, ["T3 usage connection unavailable: server is not running or its port changed."]);
    secretFree(logs);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await local.close();
    await remote.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader expires each saved SSH snapshot from its own success time", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const local = await startUsageServer(await sampleFor("codex"));
  const remoteA = await startUsageServer(await sampleFor("claudeAgent"));
  const remoteB = await startUsageServer(await sampleFor("opencode"));
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-cache-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, local.origin);
    const connectionA = { host: "fixture-a", environmentId: "env-a", token: "token-a" };
    const connectionB = { host: "fixture-b", environmentId: "env-b", token: "token-b" };
    const writeConnections = (connections: unknown[]) =>
      writeFile(
        configPath,
        JSON.stringify({ origin: local.origin, token: "fixture-token", sshConnections: connections }),
        { mode: 0o600 },
      );
    await writeConnections([connectionA, connectionB]);
    const homeA = await writeRemoteEnvironment(root, "home-a", remoteA.origin, "env-a");
    const homeB = await writeRemoteEnvironment(root, "home-b", remoteB.origin, "env-b");
    const homes: Record<string, string> = { "fixture-a": homeA, "fixture-b": homeB };
    const spawn = childProcess.spawn;
    context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
      assert.equal(command, "/usr/bin/ssh");
      assert.equal(
        args.includes("token-a") || args.includes("token-b") || args.includes("fixture-token"),
        false,
        "credentials never enter SSH arguments",
      );
      const home = homes[args.at(-2) ?? ""];
      assert.ok(home, "each saved SSH connection reaches its own stub");
      return spawn("/bin/sh", ["-c", args.at(-1)!], {
        ...options,
        env: { ...process.env, HOME: home },
        stdio: ["pipe", "pipe", "ignore"],
      });
    });
    syncBuiltinESMExports();
    local.state.wsMode = "hang";
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    await timeoutLocalPoll(reader, local);
    assert.equal(reader.health.state, "ready");
    assert.deepEqual(reader.stale, {});
    const claude = reader.snapshots["t3-claude"];
    const opencode = reader.snapshots["t3-opencode"];
    assert.ok(claude && opencode);

    context.mock.timers.tick(4 * 60_000);
    remoteA.state.wsMode = "error-exit";
    await timeoutLocalPoll(reader, local);
    assert.equal(reader.health.state, "ready");
    assert.equal(reader.snapshots["t3-claude"], claude, "the failed environment reuses its cached snapshot");
    assert.deepEqual(reader.snapshots["t3-opencode"], opencode);
    assert.deepEqual(reader.stale, { "t3-claude": true }, "only the cached provider is stale");
    await timeoutLocalPoll(reader, local);
    assert.deepEqual(reader.stale, { "t3-claude": true }, "repeated reuse does not refresh the cached age");

    context.mock.timers.tick(60_000 + 1_000);
    await timeoutLocalPoll(reader, local);
    assert.equal(reader.health.state, "ready");
    assert.equal(reader.snapshots["t3-claude"], undefined, "the failed environment expires after five minutes");
    assert.deepEqual(reader.snapshots["t3-opencode"], opencode);
    assert.deepEqual(reader.stale, {});
    await timeoutLocalPoll(reader, local);
    assert.equal(reader.snapshots["t3-claude"], undefined, "repeated polls do not restore an expired cache");

    remoteB.state.wsMode = "error-exit";
    await timeoutLocalPoll(reader, local);
    assert.equal(reader.health.state, "degraded");
    assert.deepEqual(reader.snapshots["t3-opencode"], opencode);
    assert.deepEqual(reader.stale, { "t3-opencode": true });
    await timeoutLocalPoll(reader, local);
    assert.deepEqual(reader.snapshots["t3-opencode"], opencode, "cached provider stays until its own five minutes");
    context.mock.timers.tick(5 * 60_000 + 1_000);
    await timeoutLocalPoll(reader, local);
    assert.deepEqual(reader.snapshots, {}, "both failed snapshots disappear just past five minutes");
    assert.deepEqual(reader.stale, {});
    await timeoutLocalPoll(reader, local);
    assert.deepEqual(reader.snapshots, {}, "repeated failed polls keep expired snapshots gone");

    remoteB.state.wsMode = "sample";
    await timeoutLocalPoll(reader, local);
    assert.equal(reader.health.state, "ready");
    assert.deepEqual(reader.snapshots["t3-opencode"], opencode, "recovery publishes fresh windows");
    assert.deepEqual(reader.stale, {});
    secretFree(logs);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await local.close();
    await remoteA.close();
    await remoteB.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader discards cached values when a saved connection changes or is removed", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  const local = await startUsageServer(await sampleFor("codex"));
  const remoteA = await startUsageServer(await sampleFor("claudeAgent"));
  const remoteB = await startUsageServer(await sampleFor("opencode"));
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-identity-"));
  const logs: string[] = [];
  try {
    local.state.wsMode = "unavailable";
    const { configPath, runtimePath } = await writeConnection(root, local.origin);
    const connectionA = { host: "fixture-a", environmentId: "env-a", token: "token-a" };
    const connectionB = { host: "fixture-b", environmentId: "env-b", token: "token-b" };
    const writeConnections = (connections: unknown[]) =>
      writeFile(
        configPath,
        JSON.stringify({ origin: local.origin, token: "fixture-token", sshConnections: connections }),
        { mode: 0o600 },
      );
    await writeConnections([connectionA, connectionB]);
    const homeA = await writeRemoteEnvironment(root, "home-a", remoteA.origin, "env-a");
    const homeB = await writeRemoteEnvironment(root, "home-b", remoteB.origin, "env-b");
    const homes: Record<string, string> = { "fixture-a": homeA, "fixture-b": homeB };
    const spawn = childProcess.spawn;
    context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
      assert.equal(command, "/usr/bin/ssh");
      return spawn("/bin/sh", ["-c", args.at(-1)!], {
        ...options,
        env: { ...process.env, HOME: homes[args.at(-2) ?? ""]! },
        stdio: ["pipe", "pipe", "ignore"],
      });
    });
    syncBuiltinESMExports();
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    assert.ok(reader.snapshots["t3-claude"] && reader.snapshots["t3-opencode"]);
    assert.deepEqual(reader.stale, {});

    remoteA.state.wsMode = "error-exit";
    remoteB.state.wsMode = "error-exit";
    await reader.refresh();
    assert.deepEqual(reader.stale, { "t3-claude": true, "t3-opencode": true });
    assert.ok(reader.snapshots["t3-claude"] && reader.snapshots["t3-opencode"]);

    await writeConnections([{ ...connectionA, token: "token-replaced" }, connectionB]);
    await reader.refresh();
    assert.equal(
      reader.snapshots["t3-claude"],
      undefined,
      "a changed connection identity discards its cache immediately",
    );
    assert.ok(reader.snapshots["t3-opencode"], "unchanged connection keeps its cached value");
    assert.deepEqual(reader.stale, { "t3-opencode": true });

    await writeConnections([{ ...connectionA, token: "token-replaced" }]);
    await reader.refresh();
    assert.equal(reader.snapshots["t3-opencode"], undefined, "a removed connection discards its cache immediately");
    assert.deepEqual(reader.stale, {});

    remoteA.state.wsMode = "sample";
    remoteB.state.wsMode = "sample";
    await writeConnections([connectionA, connectionB]);
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    assert.ok(reader.snapshots["t3-claude"] && reader.snapshots["t3-opencode"]);
    assert.deepEqual(reader.stale, {}, "recovery clears stale marks");
    secretFree(logs);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await local.close();
    await remoteA.close();
    await remoteB.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader prefers fresh local windows then fresh SSH in configuration order", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  const local = await startUsageServer(await sampleFor("codex", 13));
  const remoteA = await startUsageServer(await sampleFor("codex", 55));
  const remoteB = await startUsageServer(await sampleFor("codex", 77));
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-order-"));
  try {
    const { configPath, runtimePath } = await writeConnection(root, local.origin);
    const connectionA = { host: "fixture-a", environmentId: "env-a", token: "token-a" };
    const connectionB = { host: "fixture-b", environmentId: "env-b", token: "token-b" };
    const writeConnections = (connections: unknown[]) =>
      writeFile(
        configPath,
        JSON.stringify({ origin: local.origin, token: "fixture-token", sshConnections: connections }),
        { mode: 0o600 },
      );
    await writeConnections([connectionA, connectionB]);
    const homeA = await writeRemoteEnvironment(root, "home-a", remoteA.origin, "env-a");
    const homeB = await writeRemoteEnvironment(root, "home-b", remoteB.origin, "env-b");
    const homes: Record<string, string> = { "fixture-a": homeA, "fixture-b": homeB };
    const spawn = childProcess.spawn;
    context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
      assert.equal(command, "/usr/bin/ssh");
      return spawn("/bin/sh", ["-c", args.at(-1)!], {
        ...options,
        env: { ...process.env, HOME: homes[args.at(-2) ?? ""]! },
        stdio: ["pipe", "pipe", "ignore"],
      });
    });
    syncBuiltinESMExports();
    const reader = new T3UsageReader(() => {}, { configPath, runtimePath });
    await reader.refresh();
    assert.equal(reader.snapshots["t3-codex"]?.windows[0]?.usedPercent, 13, "fresh local windows win");

    local.state.wsMode = "error-exit";
    await reader.refresh();
    assert.equal(
      reader.snapshots["t3-codex"]?.windows[0]?.usedPercent,
      55,
      "first SSH environment supplies fresh windows",
    );

    await writeConnections([connectionB, connectionA]);
    await reader.refresh();
    assert.equal(
      reader.snapshots["t3-codex"]?.windows[0]?.usedPercent,
      77,
      "SSH precedence follows configuration order",
    );
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await local.close();
    await remoteA.close();
    await remoteB.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader ignores inherited Object.prototype driver names", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async () => {
  const usage = await startUsageServer(await loadSample());
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-prototype-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, usage.origin);
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    usage.state.wsMode = "prototype-driver";
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    assert.deepEqual(reader.snapshots, {});
    assert.deepEqual(logs, []);
  } finally {
    await usage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader clears a rejected SSH environment and points to SSH reconnect", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  const local = await startUsageServer(await sampleFor("codex"));
  const remote = await startUsageServer(await sampleFor("claudeAgent"));
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-ssh-rejected-"));
  const logs: string[] = [];
  try {
    const { configPath, runtimePath } = await writeConnection(root, local.origin);
    const connection = { host: "fixture-host", environmentId: "fixture-environment", token: "fixture-token" };
    await writeFile(
      configPath,
      JSON.stringify({ origin: local.origin, token: "fixture-token", sshConnections: [connection] }),
      { mode: 0o600 },
    );
    const home = await writeRemoteEnvironment(root, "remote-home", remote.origin, "fixture-environment");
    const spawn = childProcess.spawn;
    context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
      assert.equal(command, "/usr/bin/ssh");
      return spawn("/bin/sh", ["-c", args.at(-1)!], {
        ...options,
        env: { ...process.env, HOME: home },
        stdio: ["pipe", "pipe", "ignore"],
      });
    });
    syncBuiltinESMExports();
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    await reader.refresh();
    assert.equal(reader.health.state, "ready");
    assert.ok(reader.snapshots["t3-claude"]);
    assert.equal(reader.snapshots["t3-codex"]?.windows[0]?.usedPercent, 13);

    remote.state.ticketMode = "unauthorized";
    await reader.refresh();
    assert.equal(reader.snapshots["t3-claude"], undefined, "a rejected SSH credential clears cached usage immediately");
    assert.equal(reader.snapshots["t3-codex"]?.windows[0]?.usedPercent, 13);
    assert.deepEqual(reader.stale, {});
    assert.deepEqual(logs, [
      "T3 usage over SSH unavailable: credential rejected; reconnect with npm run connect:t3:ssh.",
    ]);
    await reader.refresh();
    assert.equal(logs.length, 1, "repeated rejection is logged once");

    remote.state.ticketMode = "ok";
    await reader.refresh();
    assert.ok(reader.snapshots["t3-claude"]);
    assert.equal(logs.at(-1), "T3 usage over SSH recovered.");
    secretFree(logs);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await local.close();
    await remote.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader resets SSH failure reporting when saved connections are removed", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  const local = await startUsageServer(await sampleFor("codex"));
  const remote = await startUsageServer(await sampleFor("claudeAgent"));
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-ssh-removed-"));
  const logs: string[] = [];
  const failure = "T3 usage over SSH unavailable: request or remote T3 server failed.";
  try {
    const { configPath, runtimePath } = await writeConnection(root, local.origin);
    const connection = { host: "fixture-host", environmentId: "fixture-environment", token: "fixture-token" };
    const save = (connections: unknown[]) =>
      writeFile(
        configPath,
        JSON.stringify({ origin: local.origin, token: "fixture-token", sshConnections: connections }),
        { mode: 0o600 },
      );
    await save([connection]);
    const home = await writeRemoteEnvironment(root, "remote-home", remote.origin, "fixture-environment");
    const spawn = childProcess.spawn;
    context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
      assert.equal(command, "/usr/bin/ssh");
      return spawn("/bin/sh", ["-c", args.at(-1)!], {
        ...options,
        env: { ...process.env, HOME: home },
        stdio: ["pipe", "pipe", "ignore"],
      });
    });
    syncBuiltinESMExports();
    remote.state.wsMode = "error-exit";
    const reader = new T3UsageReader((message) => logs.push(message), { configPath, runtimePath });
    await reader.refresh();
    assert.equal(logs.filter((line) => line === failure).length, 1);

    await save([]);
    await reader.refresh();
    await save([connection]);
    await reader.refresh();
    assert.equal(
      logs.filter((line) => line === failure).length,
      2,
      "removing saved connections resets SSH failure reporting",
    );
    secretFree(logs);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await local.close();
    await remote.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 usage reader terminates a socket whose server suppresses its WebSocket Close frame", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
  timeout: 5_000,
}, async (context) => {
  const exitPayload = Buffer.from(JSON.stringify(await sampleFor("codex")));
  const sockets = new Set<Duplex>();
  let sawClientClose = false;
  let resolveClientDisconnected!: () => void;
  const clientDisconnected = new Promise<void>((resolve) => {
    resolveClientDisconnected = resolve;
  });
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/auth/websocket-ticket") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ticket: "fixture-ticket" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on("upgrade", (req, socket, head) => {
    sockets.add(socket);
    socket.on("error", () => {});
    // Node's HTTP server keeps upgraded sockets half-open on peer FIN; destroy on EOF so the test observes client termination.
    socket.on("end", () => {
      resolveClientDisconnected();
      socket.destroy();
    });
    socket.on("close", () => {
      sockets.delete(socket);
      resolveClientDisconnected();
    });
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let buffer = Buffer.from(head);
    const sendTextFrame = (payload: Buffer) => {
      const header =
        payload.length < 126
          ? Buffer.from([0x81, payload.length])
          : (() => {
              const out = Buffer.alloc(4);
              out[0] = 0x81;
              out[1] = 126;
              out.writeUInt16BE(payload.length, 2);
              return out;
            })();
      socket.write(Buffer.concat([header, payload]));
    };
    const consumeFrames = () => {
      while (buffer.length >= 2) {
        const opcode = buffer[0]! & 0x0f;
        const masked = (buffer[1]! & 0x80) !== 0;
        let length = buffer[1]! & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLength = masked ? 4 : 0;
        if (buffer.length < offset + maskLength + length) return;
        const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
        const payload = Buffer.from(buffer.subarray(offset + maskLength, offset + maskLength + length));
        buffer = buffer.subarray(offset + maskLength + length);
        if (mask)
          for (let index = 0; index < payload.length; index++) payload[index] = payload[index]! ^ mask[index % 4]!;
        if (opcode === 1) {
          const frame = JSON.parse(payload.toString("utf8")) as { tag?: string };
          if (frame.tag === "server.getConfig") sendTextFrame(exitPayload);
        } else if (opcode === 8) {
          // Deliberately suppress the server Close frame so only the client's bounded fallback closes the socket.
          sawClientClose = true;
        }
      }
    };
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      consumeFrames();
    });
    consumeFrames();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-close-fallback-"));
  context.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  const { configPath, runtimePath } = await writeConnection(root, `http://127.0.0.1:${address.port}`);
  const reader = new T3UsageReader(() => {}, { configPath, runtimePath });
  await reader.refresh();
  assert.equal(reader.health.state, "ready");
  assert.equal(reader.snapshots["t3-codex"]?.windows[0]?.usedPercent, 13);
  await clientDisconnected;
  assert.equal(sawClientClose, true, "the client must send a Close frame before terminating");
});

test("T3 usage reader cancels unread error bodies on rejected or failed ticket responses", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-cancel-body-"));
  try {
    const { configPath, runtimePath } = await writeConnection(root, "http://127.0.0.1:3773");
    let status = 401;
    let cancelled = false;
    context.mock.method(globalThis, "fetch", async () => {
      cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":"rejected"}'));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status });
    });
    for (const [code, expectedHealth] of [
      [401, "offline"],
      [403, "offline"],
      [500, "degraded"],
    ] as const) {
      status = code;
      const reader = new T3UsageReader(() => {}, { configPath, runtimePath });
      await reader.refresh();
      assert.equal(reader.health.state, expectedHealth);
      assert.equal(cancelled, true, `HTTP ${code} ticket error body must be cancelled`);
    }
  } finally {
    context.mock.restoreAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 remote usage reader resolves default port 80 and formats Host headers when origin omits a port", {
  skip: process.platform === "win32" ? "T3 usage reader is macOS-only" : false,
}, async (context) => {
  const sample = await sampleFor("codex");
  const wsHosts: string[] = [];
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/auth/websocket-ticket") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ticket: "fixture-ticket" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket, req) => {
    wsHosts.push(String(req.headers.host ?? ""));
    socket.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as { tag?: string };
      if (frame.tag === "server.getConfig") socket.send(JSON.stringify(sample));
    });
  });
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-port80-"));
  const remoteHome = join(root, "remote-home");
  const remoteRoot = join(remoteHome, ".t3", "userdata");
  await mkdir(remoteRoot, { recursive: true });
  await writeFile(join(remoteRoot, "environment-id"), "fixture-environment");
  const logPath = join(root, "connect.jsonl");
  await writeFile(
    join(root, "sitecustomize.py"),
    `import json, os, socket
target = os.environ.get("T3_PY_PORT80_TARGET")
log_path = os.environ.get("T3_PY_CONNECT_LOG")
if target and log_path:
    target_port = int(target)
    real_create_connection = socket.create_connection
    def hooked_create_connection(address, *args, **kwargs):
        host, port = address
        with open(log_path, "a") as file:
            file.write(json.dumps([host, port]) + "\\n")
        if port == 80 and host in ("127.0.0.1", "::1"):
            return real_create_connection(("127.0.0.1", target_port), *args, **kwargs)
        return real_create_connection(address, *args, **kwargs)
    socket.create_connection = hooked_create_connection
`,
  );
  const spawn = childProcess.spawn;
  context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
    assert.equal(command, "/usr/bin/ssh");
    return spawn("/bin/sh", ["-c", args.at(-1)!], {
      ...options,
      env: {
        ...process.env,
        HOME: remoteHome,
        PYTHONPATH: root,
        PYTHONDONTWRITEBYTECODE: "1",
        T3_PY_PORT80_TARGET: String(address.port),
        T3_PY_CONNECT_LOG: logPath,
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
  });
  syncBuiltinESMExports();
  const connection = { host: "fixture-host", environmentId: "fixture-environment", token: "fixture-token" };
  try {
    for (const [origin, expectedHost, expectedHeader] of [
      ["http://127.0.0.1", "127.0.0.1", "127.0.0.1"],
      ["http://[::1]", "::1", "[::1]"],
      ["http://127.0.0.1:80", "127.0.0.1", "127.0.0.1"],
    ] as const) {
      await rm(logPath, { force: true });
      wsHosts.length = 0;
      await writeFile(
        join(remoteRoot, "server-runtime.json"),
        JSON.stringify({ version: 1, pid: process.pid, origin }),
      );
      const compact = (await t3SshRequest(
        "fixture-host",
        { ...connection, usage: true },
        new AbortController().signal,
      )) as { providers: Array<{ driver: string }> };
      assert.deepEqual(
        compact.providers.map((provider) => provider.driver),
        ["codex"],
      );
      const connections = (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as [string, unknown]);
      assert.deepEqual(connections, [
        [expectedHost, 80],
        [expectedHost, 80],
      ]);
      assert.deepEqual(wsHosts, [expectedHeader]);
    }
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
