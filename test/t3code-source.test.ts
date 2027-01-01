import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { setImmediate as yieldIO } from "node:timers/promises";
import { createServer } from "node:http";
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { T3CodeSource } from "#t3code";
import { type CodexHost, parseTaskSources } from "#agents";

const host: CodexHost = { hostId: "local", hostName: "Mac", platform: "darwin" };

test("authenticated T3 shell becomes a queue, acknowledges only the displayed revision and clears on failure", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-"));
  const now = Date.now();
  const iso = (n: number) => new Date(n).toISOString();
  const thread = (id: string, status: string, completedAt: number | null = null) => ({
    id,
    title: `Task ${id}`,
    projectId: "project",
    archivedAt: null,
    settledAt: null,
    status,
    latestRunRequestedAt: iso(now - 1000),
    activityRunStartedAt: iso(now - 1000),
    latestRunCompletedAt: completedAt ? iso(completedAt) : null,
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
  });
  const working = thread("Case", "running");
  const done = thread("case", "completed", now);
  const approval = { ...thread("approval", "waiting"), pendingRuntimeRequest: { kind: "approval" } };
  let payload = {
    schemaVersion: 2,
    threads: [
      working,
      done,
      approval,
      thread("failed", "failed", now),
      { ...thread("viewed", "completed", now), lastVisitedAt: iso(now) },
      thread("old", "completed", now - 600000),
    ],
  };
  let fail = false;
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.headers.authorization, "Bearer fixture-token");
    // T3 skips building the settled threads and idle subagents that keys never show.
    assert.equal(req.url, "/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1");
    assert.equal(req.headers["x-t3-orchestration-protocol"], "2");
    res.writeHead(fail ? 401 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const configPath = join(root, "config.json");
  const runtimePath = join(root, "runtime.json");
  await writeFile(configPath, JSON.stringify({ origin, token: "fixture-token" }), { mode: 0o600 });
  await writeFile(runtimePath, JSON.stringify({ version: 1, pid: process.pid, origin, port: address.port }));
  let opened = 0;
  const source = new T3CodeSource(() => {}, {
    configPath,
    runtimePath,
    foreground: async () => {
      opened++;
    },
  });
  try {
    source.syncDemand(parseTaskSources({ taskSource: "Codex" }), host, false);
    await source.refresh();
    assert.equal(requests, 0);
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    await refreshSnapshot(source);
    assert.equal(source.health.state, "ready");
    assert.deepEqual(
      source.slots.map((s) => [s.threadKey, s.status]),
      [
        ["Case", "working"],
        ["case", "unread"],
        ["approval", "approval"],
        ["failed", "error"],
      ],
    );
    await writeFile(
      configPath,
      JSON.stringify({ origin, token: "fixture-token", sshConnections: [{ host: "-invalid" }] }),
    );
    await refreshSnapshot(source);
    assert.equal(source.health.state, "degraded");
    assert.equal(source.slots.length, 4, "an unavailable SSH source must preserve the successful local snapshot");
    await writeFile(configPath, JSON.stringify({ origin, token: "fixture-token" }));
    await refreshSnapshot(source);
    const assignment = source.slots[1]!;
    assert.equal(await source.open(assignment, new AbortController().signal), true);
    assert.equal(opened, 1);
    assert.equal(
      source.slots.some((s) => s.threadKey === "case"),
      false,
    );
    done.latestRunCompletedAt = iso(now + 1);
    await refreshSnapshot(source);
    assert.equal(
      source.slots.some((s) => s.threadKey === "case"),
      true,
    );
    assert.equal(await source.open(assignment, new AbortController().signal), false);
    assert.equal(
      source.slots.some((s) => s.threadKey === "case"),
      true,
    );
    payload = { schemaVersion: 2, threads: [working] };
    fail = true;
    await refreshSnapshot(source);
    assert.equal(source.health.state, "degraded");
    assert.deepEqual([...source.slots], []);
    fail = false;
    await chmod(configPath, 0o644);
    const protectedRequests = requests;
    await refreshSnapshot(source);
    assert.equal(requests, protectedRequests);
    assert.equal(source.health.state, "degraded");
    await chmod(configPath, 0o600);
    await writeFile(configPath, JSON.stringify({ origin: "http://192.0.2.1:3773", token: "fixture-token" }));
    await refreshSnapshot(source);
    assert.equal(requests, protectedRequests);
    assert.equal(source.health.state, "degraded");
    source.syncDemand(parseTaskSources({ taskSource: "OpenCode" }), host, false);
    fail = false;
    const previous = requests;
    await source.refresh();
    assert.equal(requests, previous);
  } finally {
    source.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 title truncation keeps a surrogate pair crossing the length limit well-formed", {
  skip: process.platform === "win32",
}, async (context) => {
  const fixture = await t3Fixture(context);
  const { source, wait } = fixture;
  fixture.config.sshConnections = [];
  await fixture.save();
  fixture.local.payload = shell("local", `${"a".repeat(159)}😀tail`);
  try {
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    await wait(() => source.health.state === "ready");
    const title = source.slots.find((slot) => slot.threadKey === "local")?.title ?? "";
    assert.equal(title, "a".repeat(159));
    assert.equal(title.length <= 160, true);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(title), false);
  } finally {
    await fixture.close();
  }
});

test("T3 logs each connection failure reason once and its recovery without private details", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-log-"));
  let status = 200;
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(shell("task", "Private title")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const configPath = join(root, "config.json");
  const runtimePath = join(root, "runtime.json");
  await writeFile(configPath, JSON.stringify({ origin, token: "fixture-token" }), { mode: 0o600 });
  await writeFile(runtimePath, JSON.stringify({ version: 1, pid: process.pid, origin }));
  const logs: string[] = [];
  const source = new T3CodeSource((message) => logs.push(message), { configPath, runtimePath });
  try {
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    await refreshSnapshot(source);
    assert.equal(source.health.state, "ready");
    assert.deepEqual(logs, []);
    status = 401;
    await refreshSnapshot(source);
    await refreshSnapshot(source);
    assert.deepEqual(logs, [
      "T3 Code local connection unavailable: credential rejected; reconnect with npm run connect:t3.",
    ]);
    status = 200;
    await refreshSnapshot(source);
    assert.equal(source.health.state, "ready");
    assert.equal(logs.at(-1), "T3 Code local connection recovered.");
    await writeFile(runtimePath, JSON.stringify({ version: 1, pid: process.pid, origin: "http://127.0.0.1:1" }));
    await refreshSnapshot(source);
    assert.equal(logs.at(-1), "T3 Code local connection unavailable: server is not running or its port changed.");
    assert.equal(logs.length, 3);
    assert.equal(
      logs.some((line) => /fixture-token|Private title|127\.0\.0\.1/u.test(line)),
      false,
    );
  } finally {
    source.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

async function refreshSnapshot(source: T3CodeSource): Promise<void> {
  const previous = source.slots[0];
  const committed = new Promise<void>((resolve) => {
    const unsubscribe = source.subscribe(() => {
      if (
        source.health.state !== "connecting" &&
        (source.slots[0] !== previous || (source.health.state === "degraded" && !source.slots.length))
      ) {
        unsubscribe();
        resolve();
      }
    });
  });
  await source.refresh();
  await committed;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function shell(id: string, title: string, completedAt?: number) {
  return {
    schemaVersion: 2,
    threads: [
      {
        id,
        title,
        status: completedAt ? "completed" : "running",
        activityRunStartedAt: new Date(Date.now() - 1000).toISOString(),
        latestRunCompletedAt: completedAt ? new Date(completedAt).toISOString() : null,
      },
    ],
  };
}

test("T3 publishes and repeats local cycles while SSH is held without cancelling the remote request", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const root = await mkdtemp(join(tmpdir(), "deck-t3-independent-"));
  const configPath = join(root, "config.json");
  const runtimePath = join(root, "runtime.json");
  const origin = "http://127.0.0.1:3773";
  await writeFile(
    configPath,
    JSON.stringify({
      origin,
      token: "fixture-token",
      sshConnections: [{ host: "fixture-host", environmentId: "remote", token: "fixture-token" }],
    }),
    { mode: 0o600 },
  );
  await writeFile(runtimePath, JSON.stringify({ version: 1, pid: process.pid, origin }));
  let revision = 0;
  let aborted = false;
  let remoteRequests = 0;
  const localReturned = deferred<void>();
  const remoteStarted = deferred<void>();
  const release = deferred<void>();
  context.mock.method(globalThis, "fetch", async () => {
    localReturned.resolve();
    return Response.json(shell("local", `Local ${revision}`));
  });
  context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
    assert.equal(command, "/usr/bin/ssh");
    assert.equal(args.includes("StrictHostKeyChecking=yes"), true);
    remoteRequests++;
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; kill: () => void };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = () => {};
    child.stdin.on("finish", async () => {
      remoteStarted.resolve();
      await release.promise;
      child.stdout.end(JSON.stringify(shell("remote-task", "Remote")));
      child.emit("close", 0);
    });
    options.signal.addEventListener("abort", () => {
      aborted = true;
      child.emit("error", new Error("aborted"));
    });
    return child;
  });
  syncBuiltinESMExports();
  const source = new T3CodeSource(() => {}, { configPath, runtimePath, foreground: async () => {} });
  let preparation: Promise<void> | undefined;
  try {
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    preparation = source.refresh();
    await Promise.all([localReturned.promise, remoteStarted.promise]);
    for (let turn = 0; turn < 8; turn++) await yieldIO();
    assert.equal(source.slots[0]?.title, "Local 0", "ready local snapshot must publish before the held SSH response");
    await preparation;
    assert.equal(source.health.state, "connecting");
    const waitForTitle = (title: string) =>
      new Promise<void>((resolve) => {
        const unsubscribe = source.subscribe(() => {
          if (source.slots.some((slot) => slot.title === title)) {
            unsubscribe();
            resolve();
          }
        });
      });
    for (revision = 1; revision <= 3; revision++) {
      const published = waitForTitle(`Local ${revision}`);
      context.mock.timers.tick(1200);
      await source.refresh();
      await published;
    }
    assert.equal(aborted, false);
    assert.equal(remoteRequests, 1, "pending work must not overlap");
    const ready = new Promise<void>((resolve) => {
      const unsubscribe = source.subscribe(() => {
        if (source.health.state === "ready") {
          unsubscribe();
          resolve();
        }
      });
    });
    release.resolve();
    await ready;
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local", "ssh:remote:remote-task"],
    );
  } finally {
    source.stop();
    release.resolve();
    await preparation;
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

type RemoteJob = {
  input: { host: string; environmentId: string; token: string };
  signal: AbortSignal;
  finish: (payload: unknown, code?: number) => void;
};

async function t3Fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-lifecycle-"));
  const configPath = join(root, "config.json");
  const runtimePath = join(root, "runtime.json");
  const origin = "http://127.0.0.1:3773";
  const config = {
    origin,
    token: "fixture-token",
    sshConnections: [{ host: "fixture-host", environmentId: "remote", token: "fixture-token" }],
  };
  const save = async () => writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  await save();
  await writeFile(runtimePath, JSON.stringify({ version: 1, pid: process.pid, origin }));
  const jobs: RemoteJob[] = [];
  const watchers = new Set<() => void>();
  const local = {
    payload: shell("local", "Local") as { schemaVersion: number; threads: unknown[] },
    status: 200,
    gate: undefined as Promise<Response> | undefined,
    requests: 0,
  };
  const localSignals: AbortSignal[] = [];
  context.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    localSignals.push(init.signal!);
    local.requests++;
    return local.gate ?? Response.json(local.payload, { status: local.status });
  });
  context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
    assert.equal(command, "/usr/bin/ssh");
    assert.equal(args.includes("StrictHostKeyChecking=yes"), true);
    assert.equal(args.includes("ClearAllForwardings=yes"), true);
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; kill: () => void };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = () => {};
    child.stdin.on("finish", () => {
      const input = JSON.parse(child.stdin.read().toString());
      jobs.push({
        input,
        signal: options.signal,
        finish(payload, code = 0) {
          child.stdout.end(JSON.stringify(payload));
          child.emit("close", code);
        },
      });
      for (const watcher of watchers) watcher();
    });
    options.signal.addEventListener("abort", () => {
      child.emit("close", null, "SIGTERM");
      child.emit("error", new Error("aborted"));
    });
    return child;
  });
  syncBuiltinESMExports();
  const opened: (string | undefined)[] = [];
  const logs: string[] = [];
  const source = new T3CodeSource((message) => logs.push(message), {
    configPath,
    runtimePath,
    foreground: async (threadUrl) => {
      opened.push(threadUrl);
    },
  });
  const waitJob = (count: number) =>
    new Promise<RemoteJob>((resolve) => {
      const check = () => {
        if (jobs.length >= count) {
          watchers.delete(check);
          resolve(jobs[count - 1]!);
        }
      };
      watchers.add(check);
      check();
    });
  const wait = (predicate: () => boolean) =>
    new Promise<void>((resolve) => {
      const unsubscribe = source.subscribe(() => {
        if (predicate()) {
          unsubscribe();
          resolve();
        }
      });
      if (predicate()) {
        unsubscribe();
        resolve();
      }
    });
  return {
    source,
    logs,
    opened,
    config,
    save,
    configPath,
    runtimePath,
    jobs,
    local,
    localSignals,
    waitJob,
    wait,
    async close() {
      source.stop();
      context.mock.restoreAll();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("T3 pending snapshots keep observation time; empty success and failure clear only their environment", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, local } = fixture;
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    const first = await waitJob(1);
    first.finish(shell("task", "Remote"));
    await wait(() => source.health.state === "ready");
    const remote = source.slots.find((slot) => slot.threadKey === "ssh:remote:task")!;
    const oldChangedAt = source.health.changedAt;
    context.mock.timers.tick(5000);
    await source.refresh();
    const second = await waitJob(2);
    await wait(() => source.slots[0]?.observedAt !== 0);
    assert.equal(
      source.slots.find((slot) => slot.threadKey === "ssh:remote:task"),
      remote,
    );
    assert.equal(remote.observedAt, 0);
    assert.equal(source.health.changedAt, oldChangedAt);
    assert.equal(source.health.state, "ready");
    second.finish({}, 1);
    await wait(() => source.health.state === "degraded");
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local"],
    );
    context.mock.timers.tick(5000);
    await source.refresh();
    (await waitJob(3)).finish(shell("task", "Recovered"));
    await wait(() => source.health.state === "ready");
    local.payload = { schemaVersion: 2, threads: [] };
    context.mock.timers.tick(5000);
    await source.refresh();
    const fourth = await waitJob(4);
    await wait(() => !source.slots.some((slot) => slot.threadKey === "local"));
    assert.deepEqual(
      source.slots.map((slot) => slot.title),
      ["Recovered"],
    );
    fourth.finish({ schemaVersion: 2, threads: [] });
    await wait(() => source.slots.length === 0);
    assert.equal(source.health.state, "ready");
  } finally {
    await fixture.close();
  }
});

test("T3 keeps the verified remote tasks through one SSH deadline, recovers, and clears on repeated deadlines", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const deadlines: AbortController[] = [];
  let localDeadlines = 0;
  context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    // Local loopback reads keep four seconds; only SSH deadlines are collected for the aborts below.
    if (milliseconds === 4000) {
      localDeadlines++;
      return new AbortController().signal;
    }
    assert.equal(milliseconds, 8000);
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob } = fixture;
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    (await waitJob(1)).finish(shell("task", "Remote"));
    await wait(() => source.health.state === "ready");
    const remote = source.slots.find((slot) => slot.threadKey === "ssh:remote:task")!;
    context.mock.timers.tick(5000);
    await source.refresh();
    // The remote reader's own deadline exits with its dedicated status, which counts as a timeout.
    (await waitJob(2)).finish({}, 4);
    await wait(() => source.health.state === "degraded");
    assert.equal(
      source.slots.find((slot) => slot.threadKey === "ssh:remote:task"),
      remote,
    );
    assert.equal(remote.observedAt, 100_000, "a timeout must not refresh the retained snapshot's age");

    context.mock.timers.tick(5000);
    await source.refresh();
    (await waitJob(3)).finish(shell("task", "Recovered"));
    await wait(() => source.health.state === "ready");
    assert.equal(source.slots.find((slot) => slot.threadKey === "ssh:remote:task")?.title, "Recovered");

    context.mock.timers.tick(5000);
    await source.refresh();
    await waitJob(4);
    deadlines.at(-1)!.abort(new DOMException("Request deadline", "TimeoutError"));
    await wait(() => source.health.state === "degraded");
    assert.equal(source.slots.find((slot) => slot.threadKey === "ssh:remote:task")?.title, "Recovered");
    context.mock.timers.tick(5000);
    await source.refresh();
    await waitJob(5);
    deadlines.at(-1)!.abort(new DOMException("Request deadline", "TimeoutError"));
    await wait(() => !source.slots.some((slot) => slot.threadKey === "ssh:remote:task"));
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local"],
    );
    assert.ok(localDeadlines > 0);
  } finally {
    await fixture.close();
  }
});

test("T3 keeps local tasks through one HTTP deadline and clears them on the next deadline", {
  skip: process.platform === "win32",
}, async (context) => {
  const fixture = await t3Fixture(context);
  const { source, wait } = fixture;
  try {
    fixture.config.sshConnections = [];
    await fixture.save();
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    await wait(() => source.health.state === "ready");
    const local = source.slots[0];
    context.mock.method(globalThis, "fetch", async () => {
      throw new DOMException("Request deadline", "TimeoutError");
    });
    await source.refresh();
    await wait(() => source.health.state === "degraded");
    assert.equal(source.slots[0], local);
    await source.refresh();
    await wait(() => source.slots.length === 0);
    assert.equal(source.health.state, "degraded");
  } finally {
    await fixture.close();
  }
});

test("T3 clears only the affected SSH environment immediately on auth rejection and malformed replies", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob } = fixture;
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    (await waitJob(1)).finish(shell("task", "Remote"));
    await wait(() => source.health.state === "ready");
    context.mock.timers.tick(5000);
    await source.refresh();
    (await waitJob(2)).finish({}, 3);
    await wait(() => source.health.state === "degraded");
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local"],
      "an auth rejection clears the SSH environment on its first failure",
    );
    context.mock.timers.tick(5000);
    await source.refresh();
    (await waitJob(3)).finish(shell("task", "Recovered"));
    await wait(() => source.health.state === "ready");
    context.mock.timers.tick(5000);
    await source.refresh();
    (await waitJob(4)).finish("not a shell object");
    await wait(() => source.health.state === "degraded");
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local"],
      "a malformed reply clears the SSH environment on its first failure",
    );
  } finally {
    await fixture.close();
  }
});

test("T3 acknowledges the exact remote revision during a pending cycle without resurrecting it", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob } = fixture;
  fixture.local.payload = shell("task", "Local done", 100_000);
  try {
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    (await waitJob(1)).finish(shell("task", "Done", 100_000));
    await wait(() => source.health.state === "ready");
    const assignment = source.slots.find((slot) => slot.threadKey === "ssh:remote:task")!;
    context.mock.timers.tick(5000);
    await source.refresh();
    const pending = await waitJob(2);
    assert.equal(await source.open(assignment, new AbortController().signal), true);
    const committed = deferred<void>();
    const unsubscribe = source.subscribe(() => {
      unsubscribe();
      committed.resolve();
    });
    pending.finish(shell("task", "Done", 100_000));
    await committed.promise;
    for (let turn = 0; turn < 4; turn++) await yieldIO();
    assert.equal(
      source.slots.some((slot) => slot.threadKey === "ssh:remote:task"),
      false,
    );
    context.mock.timers.tick(5000);
    await source.refresh();
    (await waitJob(3)).finish(shell("task", "Done again", 100_001));
    await wait(() => source.slots.some((slot) => slot.title === "Done again"));
    assert.equal(await source.open(assignment, new AbortController().signal), false);
    assert.equal(source.slots.find((slot) => slot.title === "Done again")?.activityAt, 100_001);
  } finally {
    await fixture.close();
  }
});

test("T3 keeps an opened thread's result until it is read, settled or pressed", {
  skip: process.platform === "win32",
}, async (context) => {
  const start = 1_000_000;
  context.mock.timers.enable({ apis: ["Date"], now: start });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob } = fixture;
  const at = (offset: number) => new Date(start + offset).toISOString();
  const thread = (id: string, extra = {}) => ({
    id,
    title: id,
    status: "completed",
    latestRunCompletedAt: at(0),
    lastVisitedAt: at(-1),
    ...extra,
  });
  const subagent = { lineage: { parentThreadId: "gone", relationshipToParent: "subagent" } };
  const workflowStep = { lineage: { parentThreadId: null, relationshipToParent: null, workflowStep: true } };
  const delegated = { delegatedFrom: { environmentId: "unknown", threadId: "origin" } };
  const statuses = async (threads: unknown[]) => {
    fixture.local.payload = {
      schemaVersion: 2,
      threads: [...threads, { id: "marker", title: "m", status: "running" }],
    };
    const before = source.slots.find((slot) => slot.threadKey === "marker");
    await source.refresh();
    const marker = () => source.slots.find((slot) => slot.threadKey === "marker");
    await wait(() => marker() !== undefined && marker() !== before);
    return source.slots.filter((slot) => slot.threadKey !== "marker").map((slot) => [slot.threadKey, slot.status]);
  };
  try {
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    await waitJob(1);
    const threads = [
      thread("opened"),
      thread("broken", { status: "failed" }),
      thread("never", { lastVisitedAt: null }),
      thread("delegated", delegated),
      thread("subagent", subagent),
      thread("workflow-step", workflowStep),
    ];
    assert.deepEqual(await statuses(threads), [
      ["opened", "unread"],
      ["broken", "error"],
      ["never", "unread"],
      ["delegated", "unread"],
    ]);
    context.mock.timers.tick(24 * 60 * 60_000);
    assert.deepEqual(await statuses(threads), [
      ["opened", "unread"],
      ["broken", "error"],
    ]);
    assert.deepEqual(
      await statuses([thread("opened", { lastVisitedAt: at(0) }), thread("broken", { settledAt: at(1) })]),
      [],
    );
    // The press outlives the five-minute window although T3 still reports the result unread.
    await statuses([thread("opened")]);
    const assignment = source.slots.find((slot) => slot.threadKey === "opened")!;
    assert.equal(await source.open(assignment, new AbortController().signal), true);
    context.mock.timers.tick(24 * 60 * 60_000);
    assert.deepEqual(await statuses([thread("opened")]), []);
    assert.deepEqual(await statuses([thread("opened", { latestRunCompletedAt: at(1) })]), [["opened", "unread"]]);
  } finally {
    await fixture.close();
  }
});

test("T3 requires a valid positive visit timestamp to retain old terminal results", {
  skip: process.platform === "win32",
}, async (context) => {
  const start = 1_000_000;
  context.mock.timers.enable({ apis: ["Date"], now: start });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob } = fixture;
  const at = (offset: number) => new Date(start + offset).toISOString();
  const terminal = at(-600_000);
  const thread = (id: string, status: string, extra = {}) => ({
    id,
    title: id,
    status,
    latestRunCompletedAt: terminal,
    ...extra,
  });
  const statuses = async (threads: unknown[]) => {
    fixture.local.payload = {
      schemaVersion: 2,
      threads: [...threads, { id: "marker", title: "m", status: "running" }],
    };
    const before = source.slots.find((slot) => slot.threadKey === "marker");
    await source.refresh();
    const marker = () => source.slots.find((slot) => slot.threadKey === "marker");
    await wait(() => marker() !== undefined && marker() !== before);
    return source.slots.filter((slot) => slot.threadKey !== "marker").map((slot) => [slot.threadKey, slot.status]);
  };
  try {
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    await waitJob(1);
    assert.deepEqual(
      await statuses([
        thread("completed-missing", "completed"),
        thread("failed-missing", "failed"),
        thread("completed-invalid", "completed", { lastVisitedAt: "not-a-date" }),
        thread("failed-invalid", "failed", { lastVisitedAt: "not-a-date" }),
        thread("completed-zero", "completed", { lastVisitedAt: "1970-01-01T00:00:00.000Z" }),
        thread("failed-zero", "failed", { lastVisitedAt: "1970-01-01T00:00:00.000Z" }),
        thread("completed-earlier", "completed", { lastVisitedAt: at(-700_000) }),
        thread("failed-earlier", "failed", { lastVisitedAt: at(-700_000) }),
        thread("completed-later", "completed", { lastVisitedAt: at(-500_000) }),
        thread("failed-later", "failed", { lastVisitedAt: at(-500_000) }),
        thread("completed-recent", "completed", { latestRunCompletedAt: at(-60_000) }),
        thread("failed-recent", "failed", { latestRunCompletedAt: at(-60_000), lastVisitedAt: "not-a-date" }),
      ]),
      [
        ["completed-earlier", "unread"],
        ["failed-earlier", "error"],
        ["completed-recent", "unread"],
        ["failed-recent", "error"],
      ],
    );
  } finally {
    await fixture.close();
  }
});

test("T3 replacement, removal, disable and stop retire only their own pending generations", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, config, save } = fixture;
  try {
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    const original = await waitJob(1);
    config.sshConnections[0]!.token = "new-token";
    await save();
    await source.refresh();
    const replacement = await waitJob(2);
    assert.equal(original.signal.aborted, true);
    assert.equal(replacement.signal.aborted, false);
    assert.equal(replacement.input.token, "new-token");
    original.finish(shell("task", "Obsolete"));
    await source.refresh();
    assert.equal(fixture.jobs.length, 2, "old finally must not clear the replacement's pending work");
    replacement.finish(shell("task", "Current"));
    await wait(() => source.slots.some((slot) => slot.title === "Current"));
    assert.equal(
      source.slots.some((slot) => slot.title === "Obsolete"),
      false,
    );
    config.sshConnections[0]!.host = "replacement-host";
    config.sshConnections[0]!.environmentId = "replacement";
    await save();
    await source.refresh();
    const renamed = await waitJob(3);
    assert.equal(
      source.slots.some((slot) => slot.threadKey === "ssh:remote:task"),
      false,
    );
    config.sshConnections = [];
    await save();
    await source.refresh();
    assert.equal(renamed.signal.aborted, true);
    assert.equal(
      source.slots.some((slot) => slot.taskSource === "t3code" && slot.threadKey?.startsWith("ssh:")),
      false,
    );
    config.sshConnections = [{ host: "fixture-host", environmentId: "remote", token: "fixture-token" }];
    await save();
    await source.refresh();
    const disabled = await waitJob(4);
    source.syncDemand(parseTaskSources({ taskSource: "Codex" }), host, false);
    assert.equal(disabled.signal.aborted, true);
    assert.deepEqual([...source.slots], []);
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    const stopped = await waitJob(5);
    source.stop();
    assert.equal(stopped.signal.aborted, true);
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    const restarted = await waitJob(6);
    disabled.finish(shell("task", "Disabled"));
    stopped.finish(shell("task", "Stopped"));
    await source.refresh();
    assert.equal(fixture.jobs.length, 6);
    assert.equal(restarted.signal.aborted, false);
    restarted.finish(shell("task", "Restarted"));
    await wait(() => source.slots.some((slot) => slot.title === "Restarted"));
    assert.equal(
      source.slots.some((slot) => slot.title === "Disabled" || slot.title === "Stopped"),
      false,
    );
  } finally {
    await fixture.close();
  }
});

test("T3 keeps SSH ordinal labels and failure logs aligned across reorder and removal", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, logs, config, save, wait, waitJob, jobs } = fixture;
  const first = { host: "fixture-host-a", environmentId: "remote", token: "fixture-token-a" };
  const second = { host: "fixture-host-b", environmentId: "other", token: "fixture-token-b" };
  const nextPublish = () =>
    new Promise<void>((resolve) => {
      const unsubscribe = source.subscribe(() => {
        unsubscribe();
        resolve();
      });
    });
  try {
    config.sshConnections = [first, second];
    await save();
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    const initialFirst = await waitJob(1);
    const initialSecond = await waitJob(2);
    assert.equal(initialFirst.input.environmentId, "remote");
    assert.equal(initialSecond.input.environmentId, "other");
    initialFirst.finish(shell("task", "Private A title"));
    initialSecond.finish(shell("task", "Private B title"));
    await wait(() => source.health.state === "ready");
    assert.deepEqual(logs, []);

    context.mock.timers.tick(5000);
    await source.refresh();
    const gated = await waitJob(3);
    const other = await waitJob(4);
    assert.equal(gated.input.environmentId, "remote");
    assert.equal(other.input.environmentId, "other");
    other.finish(shell("task", "Private B refresh"));
    await wait(() => source.slots.some((slot) => slot.title === "Private B refresh"));

    config.sshConnections = [second, first];
    await save();
    await source.refresh();
    assert.equal(jobs.length, 4, "reordering retained SSH entries must not start another request");
    assert.equal(gated.signal.aborted, false, "reordering must not restart a gated request");

    const failed = nextPublish();
    gated.finish({}, 1);
    await failed;
    assert.equal(source.health.state, "degraded");
    assert.deepEqual(logs, [
      "T3 Code SSH connection 2 connection unavailable: SSH request or remote T3 server failed.",
    ]);

    config.sshConnections = [first, second];
    await save();
    await source.refresh();
    assert.equal(jobs.length, 4, "another reorder must not restart degraded environments either");
    context.mock.timers.tick(5000);
    await source.refresh();
    const failedAgain = await waitJob(5);
    assert.equal(failedAgain.input.environmentId, "remote");
    const published = nextPublish();
    failedAgain.finish({}, 1);
    await published;
    assert.equal(logs.length, 1, "a label change must not repeat a known failure");

    config.sshConnections = [second];
    await save();
    await source.refresh();
    assert.equal(logs.length, 1, "retiring a failed environment must not log private data");
    assert.equal(jobs.length, 6, "removing a failed sibling must not touch retained work");
    assert.equal(jobs[5]!.signal.aborted, false);

    config.sshConnections = [second, first];
    await save();
    await source.refresh();
    const returned = await waitJob(7);
    assert.equal(returned.input.environmentId, "remote");
    const failedReturned = nextPublish();
    returned.finish({}, 1);
    await failedReturned;
    assert.deepEqual(logs, [
      "T3 Code SSH connection 2 connection unavailable: SSH request or remote T3 server failed.",
      "T3 Code SSH connection 2 connection unavailable: SSH request or remote T3 server failed.",
    ]);

    context.mock.timers.tick(5000);
    await source.refresh();
    const recovered = await waitJob(8);
    assert.equal(recovered.input.environmentId, "remote");
    const committed = nextPublish();
    recovered.finish(shell("task", "Private A recovered"));
    await committed;
    assert.deepEqual(logs, [
      "T3 Code SSH connection 2 connection unavailable: SSH request or remote T3 server failed.",
      "T3 Code SSH connection 2 connection unavailable: SSH request or remote T3 server failed.",
      "T3 Code SSH connection 2 connection recovered.",
    ]);
    assert.equal(
      logs.some((line) => /fixture-host|fixture-token|Private A|Private B/u.test(line)),
      false,
    );
  } finally {
    await fixture.close();
  }
});

test("T3 admits eight SSH environments concurrently and rejects excess and duplicate registrations", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, config, save } = fixture;
  try {
    config.sshConnections = Array.from({ length: 8 }, (_, index) => ({
      host: `fixture-${index}`,
      environmentId: `remote-${index}`,
      token: "fixture-token",
    }));
    await save();
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    await waitJob(8);
    assert.equal(fixture.jobs.length, 8);
    assert.ok(fixture.jobs.every((job) => !job.signal.aborted));
    await wait(() => source.slots[0]?.title === "Local");
    config.sshConnections.push({ host: "fixture-9", environmentId: "remote-9", token: "fixture-token" });
    await save();
    await source.refresh();
    assert.ok(fixture.jobs.every((job) => job.signal.aborted));
    assert.equal(source.health.state, "degraded");
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local"],
    );
    config.sshConnections = [
      { host: "fixture-host", environmentId: "remote", token: "fixture-token" },
      { host: "duplicate-host", environmentId: "remote", token: "fixture-token" },
    ];
    await save();
    await source.refresh();
    const admitted = await waitJob(9);
    assert.equal(fixture.jobs.length, 9);
    admitted.finish(shell("task", "Admitted"));
    await wait(() => source.slots.some((slot) => slot.title === "Admitted"));
    assert.equal(source.health.state, "degraded");
    context.mock.timers.tick(5000);
    await source.refresh();
    const cancelled = await waitJob(10);
    await chmod(fixture.configPath, 0o644);
    await source.refresh();
    assert.equal(cancelled.signal.aborted, true);
    assert.deepEqual([...source.slots], []);
    assert.equal(source.health.state, "degraded");
    assert.equal(fixture.jobs.length, 10);
  } finally {
    await fixture.close();
  }
});

test("T3 admits valid saved SSH siblings after malformed, duplicate and excess entries while local keeps reading", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, config, save, local } = fixture;
  try {
    config.sshConnections = Array.from({ length: 9 }, (_, index) => ({
      host: `fixture-${index}`,
      environmentId: `remote-${index}`,
      token: "fixture-token",
    }));
    await save();
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    await source.refresh();
    await wait(() => source.slots.some((slot) => slot.threadKey === "local"));
    assert.ok(local.requests > 0);
    assert.equal(fixture.jobs.length, 0, "nine saved entries admit no SSH environment");
    assert.equal(source.health.state, "degraded");
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local"],
    );

    config.sshConnections = [
      { host: "-invalid", environmentId: "remote", token: "fixture-token" },
      { host: "first-host", environmentId: "remote", token: "fixture-token" },
      { host: "duplicate-host", environmentId: "remote", token: "fixture-token" },
      { host: "other-host", environmentId: "other", token: "fixture-token" },
    ];
    await save();
    await source.refresh();
    const first = await waitJob(1);
    const second = await waitJob(2);
    assert.deepEqual(fixture.jobs.map((job) => job.input.host).sort(), ["first-host", "other-host"]);
    assert.deepEqual(fixture.jobs.map((job) => job.input.environmentId).sort(), ["other", "remote"]);
    first.finish(shell("task", "First"));
    second.finish(shell("task", "Other"));
    await wait(() => source.slots.some((slot) => slot.title === "First"));
    assert.equal(source.health.state, "degraded");
    assert.ok(local.requests >= 2, "local reads continue for invalid saved SSH configuration");
  } finally {
    await fixture.close();
  }
});

test("T3 runtime disappearance retires a held local response without cancelling SSH", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, local } = fixture;
  const gate = deferred<Response>();
  try {
    local.gate = gate.promise;
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    const remote = await waitJob(1);
    await source.refresh();
    for (let turn = 0; turn < 4; turn++) await yieldIO();
    assert.equal(fixture.localSignals.length, 1);
    await rm(fixture.runtimePath);
    await source.refresh();
    await wait(() => source.health.state === "degraded");
    assert.equal(fixture.localSignals[0]!.aborted, true);
    assert.equal(remote.signal.aborted, false);
    gate.resolve(Response.json(shell("local", "Obsolete local")));
    remote.finish(shell("task", "Remote survives"));
    await wait(() => source.slots.some((slot) => slot.title === "Remote survives"));
    assert.deepEqual(
      source.slots.map((slot) => slot.title),
      ["Remote survives"],
    );
    assert.equal(source.health.state, "degraded");
  } finally {
    gate.resolve(Response.json({ schemaVersion: 2, threads: [] }));
    await fixture.close();
  }
});

test("T3 streams local history above eight MiB and ten thousand inactive threads", {
  skip: process.platform === "win32",
}, async (context) => {
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, local } = fixture;
  const history = Array.from({ length: 12_000 }, (_, index) => ({
    id: `old-${index}`,
    title: "Old task",
    status: "completed",
    latestRunCompletedAt: "2020-01-01T00:00:00.000Z",
    lineage: "x".repeat(800),
  }));
  local.payload = { schemaVersion: 2, threads: [...history, ...shell("local", "Local").threads] };
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    (await waitJob(1)).finish(shell("task", "Remote"));
    await wait(() => source.health.state !== "connecting");
    assert.equal(source.health.state, "ready");
    assert.deepEqual(
      source.slots.map((slot) => [slot.threadKey, slot.status]),
      [
        ["local", "working"],
        ["ssh:remote:task", "working"],
      ],
    );
  } finally {
    await fixture.close();
  }
});

test("T3 rejects an oversized local response without erasing an authenticated remote snapshot", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, local } = fixture;
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    (await waitJob(1)).finish(shell("task", "Remote"));
    await wait(() => source.health.state === "ready");
    const remote = source.slots.find((slot) => slot.threadKey === "ssh:remote:task");
    local.payload = shell("local", "x".repeat(8 * 1024 * 1024));
    context.mock.timers.tick(5000);
    await source.refresh();
    const pending = await waitJob(2);
    await wait(() => source.health.state === "degraded");
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["ssh:remote:task"],
    );
    assert.equal(source.slots[0], remote);
    assert.equal(pending.signal.aborted, false);
  } finally {
    await fixture.close();
  }
});

test("T3 rejects an oversized SSH response without erasing the local snapshot", {
  skip: process.platform === "win32",
}, async (context) => {
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob } = fixture;
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    (await waitJob(1)).finish(shell("task", "x".repeat(8 * 1024 * 1024)));
    await wait(() => source.health.state === "degraded" && source.slots.length === 1);
    assert.deepEqual(
      source.slots.map((slot) => [slot.threadKey, slot.status]),
      [["local", "working"]],
    );
  } finally {
    await fixture.close();
  }
});

test("T3 repeats a ready SSH environment while another SSH environment keeps its first request", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, config, save, wait, waitJob } = fixture;
  try {
    config.sshConnections.push({ host: "fast-host", environmentId: "fast", token: "fixture-token" });
    await save();
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    const held = await waitJob(1);
    (await waitJob(2)).finish(shell("task", "Fast 0"));
    await wait(() => source.slots.some((slot) => slot.title === "Fast 0"));
    for (let revision = 1; revision <= 3; revision++) {
      context.mock.timers.tick(5000);
      await source.refresh();
      const fast = await waitJob(revision + 2);
      assert.equal(fast.input.environmentId, "fast");
      fast.finish(shell("task", `Fast ${revision}`));
      await wait(() => source.slots.some((slot) => slot.title === `Fast ${revision}`));
    }
    assert.equal(held.signal.aborted, false);
    assert.equal(fixture.jobs.filter((job) => job.input.environmentId === "remote").length, 1);
    assert.equal(source.health.state, "connecting");
    held.finish(shell("task", "Released"));
    await wait(() => source.health.state === "ready");
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local", "ssh:remote:task", "ssh:fast:task"],
    );
  } finally {
    await fixture.close();
  }
});

test("T3 starts SSH reads at most every five seconds while the local read follows each caller tick", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, local, wait, waitJob } = fixture;
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    (await waitJob(1)).finish(shell("task", "Remote"));
    await wait(() => source.health.state === "ready");
    // 1200 ms and 4900 ms after the SSH read started: each local tick commits, SSH stays idle.
    for (const [step, title] of [
      [1200, "Local 1"],
      [3700, "Local 2"],
    ] as const) {
      context.mock.timers.tick(step);
      local.payload = shell("local", title);
      await source.refresh();
      await wait(() => source.slots.some((slot) => slot.title === title));
      assert.equal(fixture.jobs.length, 1);
    }
    context.mock.timers.tick(100);
    await source.refresh();
    assert.equal((await waitJob(2)).input.environmentId, "remote");
  } finally {
    await fixture.close();
  }
});

test("T3 backs off a failing SSH environment up to five minutes and resets after it recovers", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, jobs, local } = fixture;
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    let started = 1;
    const failThenRetryAfter = async (delay: number) => {
      const job = await waitJob(started);
      const settled = new Promise<void>((resolve) => {
        const unsubscribe = source.subscribe(() => {
          if (source.health.state !== "degraded") return;
          unsubscribe();
          resolve();
        });
      });
      job.finish({}, 1);
      await settled;
      await yieldIO();
      context.mock.timers.tick(delay - 1);
      const localReads = local.requests;
      await source.refresh();
      assert.equal(jobs.length, started, `no SSH retry before ${delay} ms`);
      assert.equal(local.requests, localReads + 1, "local reads keep the caller's cadence");
      await yieldIO();
      context.mock.timers.tick(1);
      await source.refresh();
      await waitJob(++started);
    };
    for (const delay of [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000])
      await failThenRetryAfter(delay);

    jobs.at(-1)!.finish(shell("task", "Recovered"));
    await wait(() => source.health.state === "ready");
    await yieldIO();
    context.mock.timers.tick(5_000);
    await source.refresh();
    started++;
    await failThenRetryAfter(5_000);
  } finally {
    await fixture.close();
  }
});

test("T3 press opens the exact local or remote thread and falls back to the application", {
  skip: process.platform === "win32",
}, async (context) => {
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, opened } = fixture;
  fixture.local.payload = shell("thread:task%3Aa/b", "Local");
  const press = async (threadKey: string) => {
    const assignment = source.slots.find((slot) => slot.threadKey === threadKey)!;
    assert.equal(await source.open(assignment, new AbortController().signal), true);
    return opened.at(-1);
  };
  const reload = async () => {
    const before = source.slots.find((slot) => slot.threadKey === "thread:task%3Aa/b");
    await source.refresh();
    await wait(() => {
      const now = source.slots.find((slot) => slot.threadKey === "thread:task%3Aa/b");
      return now !== undefined && now !== before;
    });
  };
  const environmentIdPath = join(dirname(fixture.runtimePath), "environment-id");
  try {
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    (await waitJob(1)).finish(shell("mcp:launch:1", "Remote"));
    await wait(() => source.health.state === "ready");
    assert.equal(await press("ssh:remote:mcp:launch:1"), "t3code://threads/remote/mcp%3Alaunch%3A1");
    assert.equal(await press("thread:task%3Aa/b"), undefined);
    await writeFile(environmentIdPath, "local-environment\n");
    await reload();
    assert.equal(await press("thread:task%3Aa/b"), "t3code://threads/local-environment/thread%3Atask%253Aa%2Fb");
    await writeFile(environmentIdPath, "../other?prompt=x");
    await reload();
    assert.equal(await press("thread:task%3Aa/b"), undefined);
    assert.equal(opened.length, 4);
  } finally {
    await fixture.close();
  }
});

test("T3 keeps local IDs separate from matching remote keys and escaped local prefixes", {
  skip: process.platform === "win32",
}, async (context) => {
  const start = 1_000_000;
  context.mock.timers.enable({ apis: ["Date"], now: start });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, opened } = fixture;
  const at = (offset: number) => new Date(start + offset).toISOString();
  const completed = (id: string, title: string) => ({
    id,
    title,
    status: "completed",
    activityRunStartedAt: at(-1000),
    latestRunCompletedAt: at(0),
    lastVisitedAt: at(-1),
  });
  const marker = { id: "remote-marker", title: "Marker", status: "running", activityRunStartedAt: at(-1000) };
  const localThreads = [
    completed("ssh:remote:task", "Local collision"),
    completed("local:ssh:remote:task", "Local escaped"),
  ];
  const remoteThreads = [completed("task", "Remote"), marker];
  fixture.local.payload = { schemaVersion: 2, threads: localThreads };
  await writeFile(join(dirname(fixture.runtimePath), "environment-id"), "local-environment\n");
  const press = async (threadKey: string) => {
    const assignment = source.slots.find((slot) => slot.threadKey === threadKey)!;
    assert.equal(await source.open(assignment, new AbortController().signal), true);
    return opened.at(-1);
  };
  const refreshAt = async (job: number, offset: number) => {
    context.mock.timers.tick(5000);
    await source.refresh();
    (await waitJob(job)).finish({ schemaVersion: 2, threads: remoteThreads });
    await wait(
      () =>
        source.health.state === "ready" &&
        source.slots.length > 0 &&
        source.slots.every((slot) => slot.observedAt === start + offset),
    );
  };
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    (await waitJob(1)).finish({ schemaVersion: 2, threads: remoteThreads });
    await wait(() => source.health.state === "ready" && source.slots.length === 4);
    assert.deepEqual(
      source.slots.map((slot) => [slot.threadKey, slot.title, slot.status]),
      [
        ["local:ssh:remote:task", "Local collision", "unread"],
        ["local:local:ssh:remote:task", "Local escaped", "unread"],
        ["ssh:remote:task", "Remote", "unread"],
        ["ssh:remote:remote-marker", "Marker", "working"],
      ],
    );
    assert.equal(await press("ssh:remote:task"), "t3code://threads/remote/task");
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local:ssh:remote:task", "local:local:ssh:remote:task", "ssh:remote:remote-marker"],
    );
    await refreshAt(2, 5000);
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local:ssh:remote:task", "local:local:ssh:remote:task", "ssh:remote:remote-marker"],
    );
    assert.equal(await press("local:ssh:remote:task"), "t3code://threads/local-environment/ssh%3Aremote%3Atask");
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local:local:ssh:remote:task", "ssh:remote:remote-marker"],
    );
    await refreshAt(3, 10_000);
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local:local:ssh:remote:task", "ssh:remote:remote-marker"],
    );
    assert.equal(
      await press("local:local:ssh:remote:task"),
      "t3code://threads/local-environment/local%3Assh%3Aremote%3Atask",
    );
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["ssh:remote:remote-marker"],
    );
  } finally {
    await fixture.close();
  }
});

test("T3 hides threads nested in the left menu and shows their user requests on the visible ancestor", {
  skip: process.platform === "win32",
}, async (context) => {
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, local } = fixture;
  const thread = (id: string, extra = {}) => ({
    id,
    title: id,
    status: "running",
    activityRunStatus: "running",
    pendingRuntimeRequest: null,
    lineage: { parentThreadId: null, relationshipToParent: null },
    ...extra,
  });
  const child = (id: string, parentThreadId: string, extra = {}) =>
    thread(id, {
      createdBy: "agent",
      creationSource: "mcp",
      lineage: { parentThreadId, relationshipToParent: "subagent" },
      ...extra,
    });
  const asks = (kind: string, extra = {}) => ({
    activityRunStatus: "waiting",
    pendingRuntimeRequest: { id: "request", kind, ...extra },
  });
  const statuses = async (threads: unknown[]) => {
    local.payload = { schemaVersion: 2, threads: [...threads, thread("marker")] };
    const before = source.slots[0];
    await source.refresh();
    await wait(() => source.slots.length > 0 && source.slots[0] !== before);
    return source.slots.filter((slot) => slot.threadKey !== "marker").map((slot) => [slot.threadKey, slot.status]);
  };
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    await waitJob(1);
    await wait(() => source.slots.length > 0);
    const root = thread("root");
    const forked = { lineage: { parentThreadId: "root", relationshipToParent: "fork" } };
    const side = { lineage: { parentThreadId: "root", relationshipToParent: "fork", sideChat: true } };
    const workflowStep = { lineage: { parentThreadId: null, relationshipToParent: null, workflowStep: true } };
    assert.deepEqual(
      await statuses([
        child("subagent", "root"),
        thread("fork", forked),
        thread("side", side),
        thread("workflow-running", workflowStep),
        thread("workflow-done", {
          ...workflowStep,
          status: "completed",
          activityRunStatus: null,
          latestRunCompletedAt: new Date().toISOString(),
          lastVisitedAt: new Date(Date.now() - 1000).toISOString(),
        }),
        root,
        child("done", "root", {
          status: "completed",
          activityRunStatus: null,
          latestRunCompletedAt: new Date().toISOString(),
        }),
      ]),
      [
        ["fork", "working"],
        ["root", "working"],
      ],
    );
    // The request climbs through a nested parent; record order does not matter.
    assert.deepEqual(
      await statuses([child("nested", "subagent", asks("command_approval")), child("subagent", "root"), root]),
      [["root", "approval"]],
    );
    assert.deepEqual(await statuses([root, thread("side", { ...side, ...asks("user_input") })]), [
      ["root", "approval"],
    ]);
    assert.deepEqual(await statuses([root, child("subagent", "root", asks("user_input", { userOnly: true }))]), [
      ["root", "approval"],
    ]);
    const plan = { status: "completed", activityRunStatus: null, hasActionableProposedPlan: true };
    assert.deepEqual(await statuses([root, thread("side", { ...side, ...plan })]), [["root", "approval"]]);
    assert.deepEqual(await statuses([root, child("subagent", "root", plan)]), [["root", "working"]]);
    assert.deepEqual(await statuses([root, thread("workflow-plan", { ...workflowStep, ...plan })]), [
      ["root", "working"],
    ]);
    // Workflow steps surface only active user-blocking requests; a child request does not promote onto a hidden step.
    assert.deepEqual(await statuses([root, thread("workflow-ask", { ...workflowStep, ...asks("command_approval") })]), [
      ["root", "working"],
      ["workflow-ask", "approval"],
    ]);
    assert.deepEqual(
      await statuses([
        thread("workflow-parent", workflowStep),
        child("workflow-child", "workflow-parent", asks("command_approval")),
      ]),
      [["workflow-child", "approval"]],
    );
    // These requests do not wait for the user in T3.
    for (const request of [
      asks("user_input"),
      asks("auth_refresh"),
      { ...asks("command_approval"), activityRunStatus: null },
      { ...asks("command_approval"), creationSource: "provider" },
    ])
      assert.deepEqual(await statuses([root, child("subagent", "root", request)]), [["root", "working"]]);
    for (const request of [
      asks("user_input"),
      asks("auth_refresh"),
      { ...asks("command_approval"), activityRunStatus: null },
    ])
      assert.deepEqual(await statuses([root, thread("workflow-step", { ...workflowStep, ...request })]), [
        ["root", "working"],
      ]);
    // Without a visible ancestor the request stays on its own key.
    const orphan = child("orphan", "gone", asks("command_approval"));
    assert.deepEqual(await statuses([orphan]), [["orphan", "approval"]]);
    const settled = thread("gone", { settledAt: new Date().toISOString() });
    assert.deepEqual(await statuses([settled, orphan]), [["orphan", "approval"]]);
    const first = child("first", "second", asks("command_approval"));
    assert.deepEqual(await statuses([first, child("second", "first")]), [["first", "approval"]]);
  } finally {
    await fixture.close();
  }
});

test("T3 hides a task delegated from another environment only while its origin is queued", {
  skip: process.platform === "win32",
}, async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob } = fixture;
  const thread = (id: string, extra = {}) => ({
    id,
    title: id,
    status: "running",
    activityRunStatus: "running",
    ...extra,
  });
  const from = (environmentId: string, threadId: string) => ({ delegatedFrom: { environmentId, threadId } });
  await writeFile(join(dirname(fixture.runtimePath), "environment-id"), "local-environment");
  let jobs = 0;
  // Both environments carry a marker, so each assertion waits for both commits.
  const markers = () =>
    ["marker", "ssh:remote:marker"].map((key) => source.slots.find((slot) => slot.threadKey === key));
  const keys = async (local: unknown[], remote: unknown[]) => {
    fixture.local.payload = { schemaVersion: 2, threads: [...local, thread("marker")] };
    const before = markers();
    context.mock.timers.tick(5000);
    await source.refresh();
    (await waitJob(++jobs)).finish({ schemaVersion: 2, threads: [...remote, thread("marker")] });
    await wait(() => markers().every((marker, index) => marker !== undefined && marker !== before[index]));
    return source.slots
      .filter((slot) => !slot.threadKey!.endsWith("marker"))
      .map((slot) => [slot.threadKey, slot.status]);
  };
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    const delegated = thread("delegated", from("local-environment", "origin"));
    assert.deepEqual(await keys([thread("origin")], [delegated]), [["origin", "working"]]);
    assert.deepEqual(await keys([thread("delegated", from("remote", "origin"))], [thread("origin")]), [
      ["ssh:remote:origin", "working"],
    ]);
    // An absent, archived or differently owned origin leaves the task on its own key.
    assert.deepEqual(await keys([], [delegated]), [["ssh:remote:delegated", "working"]]);
    assert.deepEqual(await keys([thread("origin", { archivedAt: new Date().toISOString() })], [delegated]), [
      ["ssh:remote:delegated", "working"],
    ]);
    assert.deepEqual(await keys([thread("origin")], [thread("delegated", from("unknown", "origin"))]), [
      ["origin", "working"],
      ["ssh:remote:delegated", "working"],
    ]);
    // A request, its own or from a subagent, keeps the delegated key; an ordinary question does not.
    const request = (kind: string) => ({ activityRunStatus: "waiting", pendingRuntimeRequest: { kind } });
    assert.deepEqual(await keys([thread("origin")], [{ ...delegated, ...request("command_approval") }]), [
      ["origin", "working"],
      ["ssh:remote:delegated", "approval"],
    ]);
    const lineage = { parentThreadId: "delegated", relationshipToParent: "subagent" };
    assert.deepEqual(
      await keys([thread("origin")], [delegated, thread("child", { lineage, ...request("command_approval") })]),
      [
        ["origin", "working"],
        ["ssh:remote:delegated", "approval"],
      ],
    );
    assert.deepEqual(await keys([thread("origin")], [{ ...delegated, ...request("user_input") }]), [
      ["origin", "working"],
    ]);
  } finally {
    await fixture.close();
  }
});

test("T3 rejects conflicting repeated thread IDs within one environment without affecting another", {
  skip: process.platform === "win32",
}, async (context) => {
  const fixture = await t3Fixture(context);
  const { source, wait, waitJob, local } = fixture;
  const thread = (id: string, status: string) => ({
    id,
    title: `Task ${id}`,
    status,
    activityRunStartedAt: new Date(Date.now() - 1000).toISOString(),
    latestRunCompletedAt: status === "completed" ? new Date().toISOString() : null,
  });
  const commitLocal = async (threads: unknown[]) => {
    local.payload = { schemaVersion: 2, threads: [...threads, thread("marker", "running")] };
    const committed = new Promise<void>((resolve) => {
      const unsubscribe = source.subscribe(() => {
        unsubscribe();
        resolve();
      });
    });
    await source.refresh();
    await committed;
  };
  try {
    source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    (await waitJob(1)).finish(shell("shared", "Remote"));
    await wait(() => source.health.state === "ready");
    assert.deepEqual(
      source.slots.map((slot) => [slot.threadKey, slot.status]),
      [
        ["local", "working"],
        ["ssh:remote:shared", "working"],
      ],
    );
    await commitLocal([thread("shared", "running"), thread("shared", "completed")]);
    assert.equal(source.health.state, "degraded");
    assert.deepEqual(
      source.slots.map((slot) => [slot.threadKey, slot.status]),
      [["ssh:remote:shared", "working"]],
      "the conflicting environment must degrade without publishing ambiguous cards or erasing another environment",
    );
    await commitLocal([thread("shared", "running")]);
    assert.equal(source.health.state, "ready");
    assert.deepEqual(
      source.slots.map((slot) => [slot.threadKey, slot.status]),
      [
        ["shared", "working"],
        ["marker", "working"],
        ["ssh:remote:shared", "working"],
      ],
    );
  } finally {
    await fixture.close();
  }
});

test("T3 press passes macOS only the application and the thread link", {
  skip: process.platform === "win32",
}, async (context) => {
  const fixture = await t3Fixture(context);
  const calls: [string, string[]][] = [];
  context.mock.method(childProcess, "execFile", (file: string, args: string[], _options: unknown, done: () => void) => {
    calls.push([file, args]);
    done();
  });
  syncBuiltinESMExports();
  const source = new T3CodeSource(() => {}, { configPath: fixture.configPath, runtimePath: fixture.runtimePath });
  try {
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    (await fixture.waitJob(1)).finish(shell("task", "Remote title"));
    await new Promise<void>((resolve) => {
      const check = () => source.health.state === "ready" && resolve();
      source.subscribe(check);
      check();
    });
    const press = (threadKey: string) =>
      source.open(source.slots.find((slot) => slot.threadKey === threadKey)!, new AbortController().signal);
    assert.equal(await press("ssh:remote:task"), true);
    assert.equal(await press("local"), true);
    assert.deepEqual(calls, [
      ["/usr/bin/open", ["-b", "com.t3tools.t3code", "t3code://threads/remote/task"]],
      ["/usr/bin/open", ["-b", "com.t3tools.t3code"]],
    ]);
  } finally {
    source.stop();
    await fixture.close();
  }
});

test("T3 starts on demand using caller cadence without registering another repeating clock", {
  skip: process.platform === "win32",
}, async (context) => {
  const fixture = await t3Fixture(context);
  const clock = context.mock.method(globalThis, "setInterval");
  try {
    fixture.source.syncDemand(parseTaskSources({ taskSource: "All" }), host, false);
    await fixture.source.refresh();
    await fixture.waitJob(1);
    await fixture.wait(() => fixture.source.slots.some((slot) => slot.threadKey === "local"));
    assert.equal(clock.mock.calls.length, 0, "T3 must reuse the caller's existing cadence to preserve the wake budget");
  } finally {
    await fixture.close();
  }
});

test("T3 local source bounds private configuration and environment identity reads", {
  skip: process.platform === "win32",
  timeout: 10_000,
}, async (context) => {
  const fixture = await t3Fixture(context);
  const { source, wait, opened } = fixture;
  fixture.config.sshConnections = [];
  const runtimeDir = dirname(fixture.runtimePath);
  const environmentPath = join(runtimeDir, "environment-id");
  const environmentTarget = join(runtimeDir, "environment-target");
  const configTarget = join(runtimeDir, "config-target.json");
  let demanded = false;
  const demand = async (state: "degraded" | "ready") => {
    const settled = wait(() => source.health.state === state);
    if (demanded) await source.refresh();
    else {
      demanded = true;
      source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    }
    await settled;
  };
  try {
    for (const create of [
      async () => {
        await writeFile(configTarget, JSON.stringify(fixture.config), { mode: 0o600 });
        await symlink(configTarget, fixture.configPath);
      },
      async () => {
        childProcess.execFileSync("/usr/bin/mkfifo", [fixture.configPath]);
      },
      async () => {
        await writeFile(fixture.configPath, "x".repeat(16_385), { mode: 0o600 });
      },
    ]) {
      await rm(fixture.configPath, { recursive: true, force: true });
      await create();
      const before = fixture.local.requests;
      await demand("degraded");
      assert.equal(fixture.local.requests, before, "an unsafe configuration must fail before HTTP");
      await rm(fixture.configPath, { recursive: true, force: true });
      await fixture.save();
      await demand("ready");
    }
    for (const create of [
      async () => {
        await writeFile(environmentTarget, "linked-environment\n");
        await symlink(environmentTarget, environmentPath);
      },
      async () => {
        childProcess.execFileSync("/usr/bin/mkfifo", [environmentPath]);
      },
      async () => {
        await writeFile(environmentPath, `linked-environment${" ".repeat(2_000)}\n`);
      },
    ]) {
      await rm(environmentPath, { recursive: true, force: true });
      await create();
      const beforeRequests = fixture.local.requests;
      const beforeOpened = opened.length;
      const refreshed = wait(() => fixture.local.requests > beforeRequests && source.health.state === "ready");
      await source.refresh();
      await refreshed;
      const slot = source.slots.find((candidate) => candidate.threadKey === "local");
      assert.ok(slot);
      assert.equal(await source.open(slot, new AbortController().signal), true);
      assert.equal(opened.length, beforeOpened + 1);
      assert.equal(opened.at(-1), undefined, "an unsafe environment identity must not become a link target");
    }
  } finally {
    await fixture.close();
  }
});

test("T3 local source rejects hardlinked private configuration while accepting hardlinked runtime files", {
  skip: process.platform === "win32",
  timeout: 10_000,
}, async (context) => {
  const fixture = await t3Fixture(context);
  const { source, wait } = fixture;
  fixture.config.sshConnections = [];
  await fixture.save();
  await chmod(fixture.configPath, 0o600);
  const runtimeDir = dirname(fixture.runtimePath);
  const configAlias = join(runtimeDir, "config-hardlink.json");
  const runtimeAlias = join(runtimeDir, "runtime-hardlink.json");
  try {
    await link(fixture.configPath, configAlias);
    const degraded = wait(() => source.health.state === "degraded");
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    await degraded;
    assert.equal(fixture.local.requests, 0, "a hardlinked configuration must fail before HTTP");
    assert.equal(fixture.logs.at(-1), "T3 Code task source unavailable; check the local connection.");

    await rm(configAlias);
    const ready = wait(() => source.health.state === "ready");
    await source.refresh();
    await ready;
    assert.equal(fixture.local.requests, 1);
    assert.deepEqual(
      source.slots.map((slot) => slot.threadKey),
      ["local"],
    );

    await link(fixture.runtimePath, runtimeAlias);
    const refreshed = wait(() => fixture.local.requests === 2 && source.health.state === "ready");
    await source.refresh();
    await refreshed;
    assert.equal(source.health.state, "ready");
  } finally {
    await fixture.close();
  }
});

test("T3 local source rejects invalid runtime inputs before HTTP or probing and reads a valid fixture", {
  skip: process.platform === "win32",
  timeout: 10_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-runtime-source-"));
  const origin = "http://127.0.0.1:3773";
  const configPath = join(root, "config.json");
  const runtimePath = join(root, "runtime.json");
  await writeFile(configPath, JSON.stringify({ origin, token: "fixture-token" }), { mode: 0o600 });
  const realUid = process.getuid!();
  let getuidImpl: () => number = () => realUid;
  let requests = 0;
  const probes: number[] = [];
  context.mock.method(process as { getuid: () => number }, "getuid", () => getuidImpl());
  context.mock.method(process, "kill", (pid: number) => {
    probes.push(pid);
  });
  context.mock.method(globalThis, "fetch", async () => {
    requests++;
    return Response.json(shell("local", "Local"));
  });
  const sources: T3CodeSource[] = [];
  const waitForState = (source: T3CodeSource, state: string) =>
    new Promise<void>((resolve) => {
      const unsubscribe = source.subscribe(() => {
        if (source.health.state === state) {
          unsubscribe();
          resolve();
        }
      });
      if (source.health.state === state) {
        unsubscribe();
        resolve();
      }
    });
  const createSource = () => {
    const source = new T3CodeSource(() => {}, {
      configPath,
      runtimePath,
      foreground: async () => {},
    });
    sources.push(source);
    return source;
  };
  const writeRuntime = async (value: unknown) => {
    await rm(runtimePath, { recursive: true, force: true });
    await writeFile(runtimePath, JSON.stringify(value));
  };
  const rejectsBeforeIO = async () => {
    const beforeProbes = probes.length;
    const beforeRequests = requests;
    const source = createSource();
    const degraded = waitForState(source, "degraded");
    source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    await degraded;
    assert.equal(source.health.state, "degraded");
    assert.equal(probes.length, beforeProbes);
    assert.equal(requests, beforeRequests);
  };
  try {
    const symlinkTarget = join(root, "target-runtime.json");
    await writeFile(symlinkTarget, JSON.stringify({ version: 1, origin, pid: process.pid }));
    await rm(runtimePath, { recursive: true, force: true });
    await symlink(symlinkTarget, runtimePath);
    await rejectsBeforeIO();

    await writeRuntime({ version: 1, origin, pid: process.pid, pad: "x".repeat(20_000) });
    await rejectsBeforeIO();

    await rm(runtimePath, { recursive: true, force: true });
    await mkdir(runtimePath);
    await rejectsBeforeIO();

    await rm(runtimePath, { recursive: true, force: true });
    childProcess.execFileSync("/usr/bin/mkfifo", [runtimePath]);
    await rejectsBeforeIO();

    await writeRuntime({ version: 1, origin, pid: process.pid });
    let uidReads = 0;
    getuidImpl = () => (++uidReads === 1 ? realUid : realUid === 0 ? 1 : realUid + 1);
    await rejectsBeforeIO();
    assert.equal(uidReads, 2, "runtime UID check must run after config passes");
    getuidImpl = () => realUid;

    for (const pid of [0, -1, true, "123", 1.5, 2_147_483_648]) {
      await writeRuntime({ version: 1, origin, pid });
      await rejectsBeforeIO();
    }

    await writeRuntime({ version: 1, origin, pid: process.pid });
    const valid = createSource();
    const ready = waitForState(valid, "ready");
    valid.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
    await ready;
    assert.deepEqual(probes, [process.pid]);
    assert.equal(requests, 1);
    assert.deepEqual(
      valid.slots.map((slot) => [slot.threadKey, slot.title]),
      [["local", "Local"]],
    );
  } finally {
    for (const source of sources) source.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("T3 local source cancels unread error bodies on rejected or failed shell responses", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-cancel-body-"));
  const origin = "http://127.0.0.1:3773";
  const configPath = join(root, "config.json");
  const runtimePath = join(root, "runtime.json");
  await writeFile(configPath, JSON.stringify({ origin, token: "fixture-token" }), { mode: 0o600 });
  await writeFile(runtimePath, JSON.stringify({ version: 1, pid: process.pid, origin }));
  let status = 401;
  let cancelled = false;
  context.mock.method(globalThis, "fetch", async () => {
    cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":"unavailable"}'));
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(body, { status });
  });
  const sources: T3CodeSource[] = [];
  try {
    for (const code of [401, 403, 500] as const) {
      status = code;
      const source = new T3CodeSource(() => {}, { configPath, runtimePath, foreground: async () => {} });
      sources.push(source);
      const degraded = new Promise<void>((resolve) => {
        const unsubscribe = source.subscribe(() => {
          if (source.health.state === "degraded") {
            unsubscribe();
            resolve();
          }
        });
      });
      source.syncDemand(parseTaskSources({ taskSource: "T3 Code" }), host, false);
      await degraded;
      assert.equal(source.health.state, "degraded");
      assert.deepEqual(source.slots, []);
      assert.equal(cancelled, true, `HTTP ${code} shell error body must be cancelled`);
      source.stop();
    }
  } finally {
    for (const source of sources) source.stop();
    context.mock.restoreAll();
    await rm(root, { recursive: true, force: true });
  }
});
