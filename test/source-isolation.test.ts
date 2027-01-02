import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fsPromises from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net, { type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { createMicroSnapshot, host as macHost } from "./support/micro-snapshot.js";

if (!process.env.DECK_SOURCE_TEST_HOME) {
  test("Codex lifecycle scenarios isolate state before the first source import", async () => {
    const home = await fsPromises.mkdtemp(join(tmpdir(), "deck-source-process-"));
    try {
      const result = spawnSync(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), "--test", "--test-reporter=tap", fileURLToPath(import.meta.url)],
        {
          env: {
            ...process.env,
            NODE_TEST_CONTEXT: undefined,
            HOME: home,
            USERPROFILE: home,
            LOCALAPPDATA: home,
            XDG_STATE_HOME: home,
            CODEX_HOME: join(home, "codex"),
            DECK_SOURCE_TEST_HOME: home,
          },
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /# fail 0/);
      const stateRoot =
        process.platform === "darwin"
          ? join(home, "Library", "Application Support", "AgentDeck")
          : join(home, "AgentDeck");
      const identity = JSON.parse(await fsPromises.readFile(join(stateRoot, "host.json"), "utf8"));
      assert.equal(identity.hostId, "56fd97ad-7073-42cc-85ce-befa17546d7c");
      assert.equal(identity.platform, process.platform);
      assert.deepEqual(
        await fsPromises.readdir(stateRoot),
        ["host.json"],
        "atomic host writes leave only temporary state",
      );
    } finally {
      await fsPromises.rm(home, { recursive: true, force: true });
    }
  });
} else {
  const { CodexMicroRendererBridge, CodexSource } = await import("#codex");
  const { getOrCreateHostIdentity, readHostIdentity } = await import("../src/runtime/host-identity.js");
  const host = { ...macHost, platform: process.platform as "darwin" | "win32" };

  function gate<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  async function drain() {
    for (let turn = 0; turn < 15; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async function isolate(context: TestContext) {
    const home = await fsPromises.mkdtemp(join(process.env.DECK_SOURCE_TEST_HOME!, "lifecycle-"));
    const previous = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      CODEX_HOME: process.env.CODEX_HOME,
    };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.LOCALAPPDATA = home;
    process.env.XDG_STATE_HOME = home;
    process.env.CODEX_HOME = join(home, "codex");
    context.after(async () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fsPromises.rm(home, { recursive: true, force: true });
    });
    context.after(syncBuiltinESMExports);
  }

  async function temporaryHostState(context: TestContext) {
    const root = await fsPromises.mkdtemp(join(tmpdir(), "host-identity-atomic-"));
    context.after(() => fsPromises.rm(root, { recursive: true, force: true }));
    const directory = join(root, "state");
    return { directory, path: join(directory, "host.json") };
  }

  test("host identity atomic writes remove writer temporaries and preserve sentinels on failure", async (context) => {
    const { directory, path } = await temporaryHostState(context);
    const clock = 1_765_000_000_000;
    context.mock.method(Date, "now", () => clock);
    await fsPromises.mkdir(directory, { recursive: true });
    const sentinel = {
      hostId: "22222222-2222-4222-8222-222222222222",
      hostName: "sentinel-host",
      platform: process.platform === "darwin" ? "win32" : "darwin",
    };
    const destination = `${JSON.stringify(sentinel, null, 2)}\n`;
    await fsPromises.writeFile(path, destination, { mode: 0o640 });
    const destinationMode = (await fsPromises.stat(path)).mode & 0o777;
    const oldTemporary = `${path}.${process.pid}.${clock}.tmp`;
    const unrelatedTemporary = join(directory, ".host.json.preexisting.tmp");
    await fsPromises.writeFile(oldTemporary, "old temporary sentinel\n");
    await fsPromises.writeFile(unrelatedTemporary, "unrelated temporary sentinel\n");
    const expectedEntries = [".host.json.preexisting.tmp", "host.json", `host.json.${process.pid}.${clock}.tmp`].sort();
    const original = { writeFile: fsPromises.writeFile, rename: fsPromises.rename };
    const restore = () => {
      fsPromises.writeFile = original.writeFile;
      fsPromises.rename = original.rename;
      syncBuiltinESMExports();
    };
    const expectUnchanged = async () => {
      assert.equal(await fsPromises.readFile(path, "utf8"), destination);
      if (process.platform !== "win32") {
        assert.equal((await fsPromises.stat(path)).mode & 0o777, destinationMode);
      }
      assert.equal(await fsPromises.readFile(oldTemporary, "utf8"), "old temporary sentinel\n");
      assert.equal(await fsPromises.readFile(unrelatedTemporary, "utf8"), "unrelated temporary sentinel\n");
      assert.deepEqual((await fsPromises.readdir(directory)).sort(), expectedEntries);
    };

    const writeFailure = Object.assign(new Error("forced host identity write failure"), { code: "EIO" });
    fsPromises.writeFile = (async (file: unknown, data: unknown, options: unknown) => {
      await original.writeFile(file as string, data as string, options as never);
      throw writeFailure;
    }) as unknown as typeof fsPromises.writeFile;
    syncBuiltinESMExports();
    try {
      await assert.rejects(getOrCreateHostIdentity(path), (error) => error === writeFailure);
    } finally {
      restore();
    }
    await expectUnchanged();

    const renameFailure = Object.assign(new Error("forced host identity rename failure"), { code: "EIO" });
    fsPromises.rename = (async () => {
      throw renameFailure;
    }) as unknown as typeof fsPromises.rename;
    syncBuiltinESMExports();
    try {
      await assert.rejects(getOrCreateHostIdentity(path), (error) => error === renameFailure);
    } finally {
      restore();
    }
    await expectUnchanged();

    const retried = await getOrCreateHostIdentity(path);
    assert.equal(retried.hostId, sentinel.hostId);
    assert.equal(retried.hostName, sentinel.hostName);
    assert.equal(retried.platform, process.platform);
    assert.deepEqual(await readHostIdentity(path), retried);
    assert.deepEqual((await fsPromises.readdir(directory)).sort(), expectedEntries);
    assert.equal(await fsPromises.readFile(oldTemporary, "utf8"), "old temporary sentinel\n");
    assert.equal(await fsPromises.readFile(unrelatedTemporary, "utf8"), "unrelated temporary sentinel\n");
    if (process.platform !== "win32") {
      assert.equal((await fsPromises.stat(path)).mode & 0o777, 0o600);
    }
  });

  test("host identity concurrent same-clock writes use unique exclusive temporaries", async (context) => {
    const { directory, path } = await temporaryHostState(context);
    context.mock.method(Date, "now", () => 1_765_000_000_001);
    const originalWriteFile = fsPromises.writeFile;
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    fsPromises.writeFile = (async (file: unknown, data: unknown, options: unknown) => {
      if (++arrivals === 2) release();
      await barrier;
      return originalWriteFile(file as string, data as string, options as never);
    }) as unknown as typeof fsPromises.writeFile;
    syncBuiltinESMExports();
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([getOrCreateHostIdentity(path), getOrCreateHostIdentity(path)]);
    } finally {
      fsPromises.writeFile = originalWriteFile;
      syncBuiltinESMExports();
    }
    assert.deepEqual(
      results.map((result) => result.status),
      ["fulfilled", "fulfilled"],
    );
    const identity = JSON.parse(await fsPromises.readFile(path, "utf8")) as { hostId: string; platform: string };
    assert.match(identity.hostId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.equal(identity.platform, process.platform);
    assert.deepEqual(await fsPromises.readdir(directory), ["host.json"]);
  });

  test("host identity write leaves a pre-existing temporary it did not create intact", async (context) => {
    const { directory, path } = await temporaryHostState(context);
    const originalWriteFile = fsPromises.writeFile;
    let existingTemporary = "";
    fsPromises.writeFile = (async (file: unknown, data: unknown, options: unknown) => {
      existingTemporary = String(file);
      await originalWriteFile(existingTemporary, "pre-existing collision sentinel\n", "utf8");
      return originalWriteFile(file as string, data as string, options as never);
    }) as unknown as typeof fsPromises.writeFile;
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        getOrCreateHostIdentity(path),
        (error) => (error as NodeJS.ErrnoException).code === "EEXIST",
      );
    } finally {
      fsPromises.writeFile = originalWriteFile;
      syncBuiltinESMExports();
    }
    assert.match(existingTemporary, /\.tmp$/);
    assert.equal(await fsPromises.readFile(existingTemporary, "utf8"), "pre-existing collision sentinel\n");
    assert.deepEqual(await fsPromises.readdir(directory), [existingTemporary.slice(directory.length + 1)]);
  });

  test("Codex source persists a platform correction only in subprocess temporary state", async (context) => {
    const stateRoot =
      process.platform === "darwin"
        ? join(process.env.HOME!, "Library", "Application Support", "AgentDeck")
        : join(process.env.LOCALAPPDATA!, "AgentDeck");
    await fsPromises.mkdir(stateRoot, { recursive: true });
    await fsPromises.writeFile(
      join(stateRoot, "host.json"),
      JSON.stringify({
        ...host,
        platform: process.platform === "darwin" ? "win32" : "darwin",
      }),
    );
    const source = new CodexSource(() => {});
    context.after(() => source.stop());
    await source.start();
    assert.equal(source.localHost?.hostId, "56fd97ad-7073-42cc-85ce-befa17546d7c");
    assert.equal(source.localHost?.platform, process.platform);
    const persisted = JSON.parse(await fsPromises.readFile(join(stateRoot, "host.json"), "utf8"));
    assert.deepEqual(persisted, source.localHost);
  });

  async function writeBridgeState(port: number, lastGeneration?: null) {
    const stateRoot =
      process.platform === "darwin"
        ? join(process.env.HOME!, "Library", "Application Support", "AgentDeck")
        : join(process.env.LOCALAPPDATA!, "AgentDeck");
    await fsPromises.mkdir(stateRoot, { recursive: true });
    await fsPromises.writeFile(join(stateRoot, "codex-micro-bridge.json"), JSON.stringify({ port }));
    if (lastGeneration === null) {
      await fsPromises.writeFile(join(stateRoot, "watcher-state.json"), JSON.stringify({ lastGeneration: null }));
    }
  }

  async function mockBridgeDiscovery(context: TestContext, port: number) {
    await writeBridgeState(port);
    context.mock.method(
      globalThis,
      "fetch",
      async (input: unknown) =>
        new Response(
          String(input).endsWith("/json/list")
            ? JSON.stringify([
                {
                  type: "page",
                  url: "app://deck/index.html",
                  webSocketDebuggerUrl: `ws://127.0.0.1:${port}/main`,
                },
              ])
            : "{}",
        ),
    );
  }

  function identities(context: TestContext, readHost: () => Promise<string>) {
    const originalLstat = fsPromises.lstat;
    const originalOpen = fsPromises.open;
    context.mock.method(fsPromises, "lstat", (async (path: unknown) => {
      if (!String(path).endsWith("host.json")) {
        throw Object.assign(new Error("isolated fixture file absent"), { code: "ENOENT" });
      }
      return {
        isSymbolicLink: () => false,
        isFile: () => true,
        size: 64,
        dev: 1,
        ino: 1,
      };
    }) as unknown as typeof fsPromises.lstat);
    context.mock.method(fsPromises, "open", (async (path: unknown) => {
      if (!String(path).endsWith("host.json")) {
        throw Object.assign(new Error("isolated fixture file absent"), { code: "ENOENT" });
      }
      const contents = Buffer.from(await readHost(), "utf8");
      return {
        stat: async () => ({
          isFile: () => true,
          size: contents.byteLength,
          dev: 1,
          ino: 1,
          uid: process.getuid?.() ?? 0,
        }),
        read: async (buffer: Buffer, offset: number, length: number, position: number | null) => {
          const start = position ?? 0;
          const bytesRead = start >= contents.byteLength ? 0 : contents.copy(buffer, offset, start, start + length);
          return { bytesRead, buffer };
        },
        close: async () => {},
      };
    }) as unknown as typeof fsPromises.open);
    syncBuiltinESMExports();
    context.after(() => {
      fsPromises.lstat = originalLstat;
      fsPromises.open = originalOpen;
      syncBuiltinESMExports();
    });
  }

  for (const outcome of ["snapshot", "error"] as const) {
    test(`Codex source ignores a late ${outcome} from its stopped generation`, async (context) => {
      await isolate(context);
      identities(context, async () => JSON.stringify(host));
      const source = new CodexSource(() => {});
      context.after(() => source.stop());
      const old = gate<ReturnType<typeof createMicroSnapshot>>();
      context.after(() => old.resolve(createMicroSnapshot()));
      context.mock.method(source.microBridge, "refresh", async () => old.promise);
      await source.start();
      const refreshing = source.refresh();
      source.stop();
      await source.start();
      const current = createMicroSnapshot();
      current.slots[0]!.title = "Current generation";
      context.mock.method(source.microBridge, "refresh", async () => current);
      await source.refresh();
      if (outcome === "snapshot") old.resolve(createMicroSnapshot());
      else {
        // The old public transport response fails after the new owner has committed.
        old.resolve(Promise.reject(new Error("old response")) as never);
      }
      await refreshing;
      assert.equal(source.localSnapshot?.snapshot.slots[0]?.title, "Current generation");
      assert.equal(source.localHealth.state, "ready");
    });
  }

  test("Codex source ignores host identity returned by a retired start", async (context) => {
    await isolate(context);
    const old = gate<string>();
    context.after(() => old.resolve(JSON.stringify(host)));
    let reads = 0;
    const fresh = { ...host, hostId: "11111111-1111-4111-8111-111111111111" };
    identities(context, async () => (++reads === 1 ? old.promise : JSON.stringify(fresh)));
    const source = new CodexSource(() => {});
    context.after(() => source.stop());
    const starting = source.start();
    source.stop();
    await source.start();
    old.resolve(JSON.stringify(host));
    await starting;
    assert.equal(source.localHost?.hostId, "11111111-1111-4111-8111-111111111111");
  });

  test("closed Codex discovery cannot adopt its old socket or disconnect a fresh connection", async (context) => {
    await isolate(context);
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    const old = gate<void>();
    const firstList = gate<void>();
    const secondList = gate<void>();
    let lists = 0;
    let connections = 0;
    server.on("connection", (socket) => {
      connections++;
      socket.on("message", (raw) => {
        const { id } = JSON.parse(String(raw)) as { id: number };
        socket.send(JSON.stringify({ id, result: { result: { value: createMicroSnapshot() } } }));
      });
    });
    let currentWork: Promise<unknown> | undefined;
    let firstWork: Promise<unknown> | undefined;
    context.after(async () => {
      old.resolve();
      await Promise.allSettled([firstWork, currentWork]);
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const waitForList = async (reached: Promise<void>, work: Promise<unknown>) => {
      let guard: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          reached,
          work,
          new Promise<void>((resolve) => {
            guard = setTimeout(resolve, 2_500);
          }),
        ]);
      } finally {
        clearTimeout(guard);
      }
    };
    await writeBridgeState(port);
    context.mock.method(globalThis, "fetch", async (input: unknown) => {
      if (String(input).endsWith("/json/list")) {
        const list = ++lists;
        if (list === 1) {
          firstList.resolve();
          await old.promise;
        } else if (list === 2) {
          secondList.resolve();
        }
        return new Response(
          JSON.stringify([
            { type: "page", url: "app://deck/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}` },
          ]),
        );
      }
      return new Response("{}");
    });
    const bridge = new CodexMicroRendererBridge(() => {});
    context.after(() => bridge.close());
    const first = bridge.refresh().then(
      () => "accepted",
      () => "retired",
    );
    firstWork = first;
    await waitForList(firstList.promise, first);
    assert.equal(lists, 1, "the first discovery is observably held");
    bridge.close();
    const current = bridge.refresh();
    currentWork = current;
    void current.catch(() => {});
    await waitForList(secondList.promise, current);
    assert.equal(lists, 2, "restart must not join the retired discovery");
    await current;
    old.resolve();
    assert.equal(await first, "retired");
    await bridge.refresh();
    assert.equal(connections, 1, "late discovery must neither open another socket nor retire the fresh one");

    // Hold actual ownership scanning after a valid CDP answer, then reopen the bridge.
    // The old annotation must not restore cached assignments or disconnect the fresh socket.
    const scanning = gate<void>();
    const releaseScan = gate<void>();
    context.after(() => releaseScan.resolve());
    let scans = 0;
    context.mock.method(fsPromises, "readdir", (async () => {
      if (++scans === 1) {
        scanning.resolve();
        await releaseScan.promise;
      }
      return [];
    }) as typeof fsPromises.readdir);
    syncBuiltinESMExports();
    bridge.close();
    const scanAt = Date.now() + 6_000;
    context.mock.method(Date, "now", () => scanAt);
    const retired = bridge.refresh().then(
      () => "accepted",
      () => "retired",
    );
    await scanning.promise;
    bridge.close();
    await bridge.refresh();
    const before = connections;
    releaseScan.resolve();
    assert.equal(await retired, "retired");
    await bridge.refresh();
    assert.equal(connections, before, "old annotation cannot disconnect the fresh socket");
  });

  test("Codex bridge ignores malformed CDP envelopes and nonnumeric request IDs", async (context) => {
    await isolate(context);
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    let requests = 0;
    server.on("connection", (socket) => {
      socket.on("message", (raw) => {
        requests++;
        const { id } = JSON.parse(String(raw)) as { id: number };
        socket.send("null");
        socket.send(JSON.stringify({ method: "Runtime.consoleAPICalled", params: {} }));
        socket.send(JSON.stringify({ id: String(id), result: { result: { value: { slots: [] } } } }));
        socket.send(JSON.stringify({ id, result: { result: { value: createMicroSnapshot() } } }));
      });
    });
    const bridge = new CodexMicroRendererBridge(() => {});
    context.after(async () => {
      bridge.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    await writeBridgeState(port);
    context.mock.method(
      globalThis,
      "fetch",
      async (input: unknown) =>
        new Response(
          String(input).endsWith("/json/list")
            ? JSON.stringify([
                { type: "page", url: "app://deck/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}` },
              ])
            : "{}",
        ),
    );
    const snapshot = await bridge.refresh();
    assert.equal(snapshot.slots[0]?.title, "Task 1");
    assert.equal(requests, 1);
  });

  test("Codex refresh cannot commit a host identity awaited across restart", async (context) => {
    await isolate(context);
    const old = gate<string>();
    context.after(() => old.resolve(JSON.stringify(host)));
    const reached = gate<void>();
    let reads = 0;
    const fresh = { ...host, hostId: "11111111-1111-4111-8111-111111111111" };
    identities(context, async () => {
      reads++;
      if (reads === 2) {
        reached.resolve();
        return old.promise;
      }
      return JSON.stringify(reads > 2 ? fresh : host);
    });
    const source = new CodexSource(() => {});
    context.after(() => source.stop());
    context.mock.method(source.microBridge, "refresh", async () => createMicroSnapshot());
    await source.start();
    const refreshing = source.refresh();
    await reached.promise;
    source.stop();
    await source.start();
    await source.refresh();
    old.resolve(JSON.stringify(host));
    await refreshing;
    assert.equal(source.localHost?.hostId, "11111111-1111-4111-8111-111111111111");
    assert.equal(source.localSnapshot?.host.hostId, "11111111-1111-4111-8111-111111111111");
    assert.equal(source.localHealth.state, "ready");
  });

  test("Codex bridge diagnostics omit selection keys and target routes while dispatch keeps the exact key", async (context) => {
    await isolate(context);
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    const routeMarker = "route-marker-c06-7f3a";
    const keyMarker = "bridge-host-c06:10000000-0000-4000-8000-0000000000c6";
    const expressions: string[] = [];
    server.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const { id, params } = JSON.parse(String(raw)) as { id: number; params?: { expression?: string } };
        expressions.push(params?.expression ?? "");
        const value = params?.expression?.includes("codex-micro-slot-signals-") ? createMicroSnapshot() : true;
        socket.send(JSON.stringify({ id, result: { result: { value } } }));
      });
    });
    const logs: string[] = [];
    const bridge = new CodexMicroRendererBridge((message) => logs.push(message));
    context.after(async () => {
      bridge.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    await writeBridgeState(port);
    context.mock.method(
      globalThis,
      "fetch",
      async (input: unknown) =>
        new Response(
          String(input).endsWith("/json/list")
            ? JSON.stringify([
                {
                  type: "page",
                  url: `app://deck/index.html?surface=${routeMarker}`,
                  webSocketDebuggerUrl: `ws://127.0.0.1:${port}`,
                },
              ])
            : "{}",
        ),
    );

    await bridge.sendAgent(5, 1, keyMarker);

    for (const line of logs) {
      assert.equal(line.includes(routeMarker), false, `route marker leaked in log: ${line}`);
      assert.equal(line.includes(keyMarker), false, `task key leaked in log: ${line}`);
    }
    assert.ok(
      logs.some((line) => line.includes(`Port ${port}`)),
      "connection diagnostics keep the loopback port",
    );
    assert.ok(
      logs.some((line) => /slot 6/i.test(line)),
      "selection diagnostics keep the Micro slot",
    );
    const event = {
      type: "codex-micro-hid-event",
      event: { key: "AG05", act: 1, slot: 5, threadKey: keyMarker },
    };
    assert.ok(
      expressions.some((expression) => expression.includes(JSON.stringify(event))),
      "dispatch payload still sends the exact task key",
    );
  });

  test("Codex bridge preserves exact completion acknowledgement across close and reopen", async (context) => {
    await isolate(context);
    const root = join(process.env.CODEX_HOME!, "sessions");
    await fsPromises.mkdir(root, { recursive: true });
    const thread = "10000000-0000-4000-8000-000000000002";
    const path = join(root, `rollout-now-${thread}.jsonl`);
    const started = Date.now() - 1_000;
    await fsPromises.writeFile(
      path,
      JSON.stringify({
        timestamp: new Date(started).toISOString(),
        type: "event_msg",
        payload: { type: "user_message" },
      }) +
        "\n" +
        JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_complete" } }) +
        "\n",
    );
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    let selected = true;
    server.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const { id } = JSON.parse(String(raw)) as { id: number };
        const value = createMicroSnapshot();
        value.slots[0]!.threadKey = thread;
        value.slots[0]!.selected = selected;
        value.slots[0]!.status = "unread";
        socket.send(JSON.stringify({ id, result: { result: { value } } }));
      });
    });
    const bridge = new CodexMicroRendererBridge(() => {});
    context.after(async () => {
      bridge.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    await writeBridgeState(port);
    context.mock.method(
      globalThis,
      "fetch",
      async (input: unknown) =>
        new Response(
          String(input).endsWith("/json/list")
            ? JSON.stringify([
                { type: "page", url: "app://deck/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}` },
              ])
            : "{}",
        ),
    );
    const acknowledged = await bridge.refresh();
    assert.equal(acknowledged.hostSessions?.find((item) => item.threadId === thread)?.status, "idle");
    selected = false;
    bridge.close();
    const reopened = await bridge.refresh();
    const retained = reopened.hostSessions?.find((item) => item.threadId === thread);
    assert.equal(retained?.status, "idle", "an acknowledged completion must not reappear on reopen");
    assert.equal(retained?.workStartedAt, started);
    assert.equal(retained?.workStartRevision, 0);
  });

  test("closing a pending Codex WebSocket handshake settles before release and permits a fresh connection", async (context) => {
    await isolate(context);
    const http = createServer();
    const server = new WebSocketServer({ noServer: true });
    const handshake = gate<void>();
    const release = gate<void>();
    const retiredClosed = gate<void>();
    let upgrades = 0;
    let connections = 0;
    const sockets = new Set<Socket>();
    http.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    http.on("upgrade", async (request, socket, head) => {
      if (++upgrades === 1) {
        socket.once("end", () => socket.destroy());
        socket.once("close", () => retiredClosed.resolve());
        handshake.resolve();
        await release.promise;
      }
      if (!socket.destroyed) server.handleUpgrade(request, socket, head, (client) => server.emit("connection", client));
    });
    server.on("connection", (socket) => {
      connections++;
      socket.on("message", (raw) => {
        const { id } = JSON.parse(String(raw)) as { id: number };
        socket.send(JSON.stringify({ id, result: { result: { value: createMicroSnapshot() } } }));
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    await writeBridgeState(port);
    context.mock.method(
      globalThis,
      "fetch",
      async (input: unknown) =>
        new Response(
          String(input).endsWith("/json/list")
            ? JSON.stringify([
                { type: "page", url: "app://deck/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}` },
              ])
            : "{}",
        ),
    );
    const bridge = new CodexMicroRendererBridge(() => {});
    // Freeze timeout delivery at its public boundary while retaining native
    // cancellation handles, including close timers from earlier transports.
    const schedule = globalThis.setTimeout;
    context.mock.method(globalThis, "setTimeout", ((
      callback: (...args: unknown[]) => void,
      _delay?: number,
      ...args: unknown[]
    ) => schedule(callback, 2_147_483_647, ...args).unref()) as typeof setTimeout);
    let retiredSettled = false;
    const retired = bridge.refresh().then(
      () => {
        retiredSettled = true;
        return "accepted";
      },
      () => {
        retiredSettled = true;
        return "retired";
      },
    );
    context.after(async () => {
      release.resolve();
      bridge.close();
      await retired;
      for (const socket of server.clients) socket.terminate();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
    });
    await handshake.promise;
    // Hold the connection guard's clock: a missing cancellation handler cannot
    // accidentally satisfy prompt retirement by reaching its 3000 ms timeout.
    bridge.close();
    const fresh = await bridge.refresh();
    assert.equal(fresh.slots[0]?.title, "Task 1", "the new generation answers while the old handshake is held");
    assert.equal(
      retiredSettled,
      true,
      "close must settle CONNECTING work before releasing the handshake or its timeout",
    );
    assert.equal(await retired, "retired");
    await retiredClosed.promise;
    assert.equal(connections, 1, "the retired handshake never becomes an accepted WebSocket");
    assert.equal(sockets.size, 1, "only the fresh transport remains connected");
    release.resolve();
    await bridge.refresh();
    assert.equal(connections, 1, "late upgrade release cannot replace the fresh socket");
    const freshClosed = gate<void>();
    [...sockets][0]!.once("close", () => freshClosed.resolve());
    bridge.close();
    await freshClosed.promise;
    assert.equal(sockets.size, 0, "closing the fresh generation releases every server transport");
    assert.equal(server.clients.size, 0);
  });

  type ConnectOptions = { port?: number | string; host?: string; path?: string };

  function installOutboundSocketStub(context: TestContext): Array<{ host: string; port: number }> {
    const attempts: Array<{ host: string; port: number }> = [];
    const prototype = net.Socket.prototype as unknown as { connect: (...args: unknown[]) => net.Socket };
    const original = prototype.connect;
    prototype.connect = function (this: net.Socket, ...args: unknown[]) {
      const first = Array.isArray(args[0]) ? args[0][0] : args[0];
      const options = first && typeof first === "object" ? (first as ConnectOptions) : {};
      const host = options.host ?? "localhost";
      attempts.push({ host, port: Number(options.port) });
      if (!options.path && host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
        process.nextTick(() => this.destroy(new Error("blocked test outbound socket")));
        return this;
      }
      return original.apply(this, args);
    };
    context.after(() => {
      prototype.connect = original;
    });
    return attempts;
  }

  async function startBridgeSocket(host: string) {
    const server = new WebSocketServer({ host, port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    let connections = 0;
    server.on("connection", (socket) => {
      connections++;
      socket.on("message", (raw) => {
        const { id } = JSON.parse(String(raw)) as { id: number };
        socket.send(JSON.stringify({ id, result: { result: { value: createMicroSnapshot() } } }));
      });
    });
    return {
      port: address.port,
      get connections() {
        return connections;
      },
      close: async () => {
        for (const socket of server.clients) socket.terminate();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  test("Codex bridge rejects version-discovery redirects before listing targets", {
    skip: process.platform !== "darwin",
  }, async (context) => {
    await isolate(context);
    let sinkRequests = 0;
    let sinkConnections = 0;
    const sink = createServer((_request, response) => {
      sinkRequests++;
      response.setHeader("Content-Type", "application/json");
      response.end("{}");
    });
    sink.on("connection", () => {
      sinkConnections++;
    });
    let listRequests = 0;
    let port = 0;
    let sinkPort = 0;
    const fixture = createServer((request, response) => {
      if (request.url === "/json/version") {
        response.statusCode = 302;
        response.setHeader("Location", `http://127.0.0.1:${sinkPort}/json/version`);
        response.end();
        return;
      }
      listRequests++;
      response.setHeader("Content-Type", "application/json");
      response.end("[]");
    });
    await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
    sinkPort = (sink.address() as import("node:net").AddressInfo).port;
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    port = (fixture.address() as import("node:net").AddressInfo).port;
    context.after(async () => {
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
      await new Promise<void>((resolve) => sink.close(() => resolve()));
    });
    await writeBridgeState(port, null);
    const bridge = new CodexMicroRendererBridge(() => {});
    context.after(() => bridge.close());
    await assert.rejects(bridge.refresh());
    assert.equal(sinkRequests, 0, "redirect target must never be requested");
    assert.equal(sinkConnections, 0, "redirect target must never be connected");
    assert.equal(listRequests, 0, "target listing must not run after a rejected version probe");
  });

  test("Codex bridge rejects target-list redirects to a loopback sink", async (context) => {
    await isolate(context);
    let sinkRequests = 0;
    let sinkConnections = 0;
    const sink = createServer((_request, response) => {
      sinkRequests++;
      response.setHeader("Content-Type", "application/json");
      response.end("[]");
    });
    sink.on("connection", () => {
      sinkConnections++;
    });
    let listRequests = 0;
    let sinkPort = 0;
    const fixture = createServer((request, response) => {
      if (request.url === "/json/version") {
        response.setHeader("Content-Type", "application/json");
        response.end("{}");
        return;
      }
      listRequests++;
      response.statusCode = 302;
      response.setHeader("Location", `http://127.0.0.1:${sinkPort}/json/list`);
      response.end();
    });
    await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
    sinkPort = (sink.address() as import("node:net").AddressInfo).port;
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    const port = (fixture.address() as import("node:net").AddressInfo).port;
    context.after(async () => {
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
      await new Promise<void>((resolve) => sink.close(() => resolve()));
    });
    await writeBridgeState(port);
    const bridge = new CodexMicroRendererBridge(() => {});
    context.after(() => bridge.close());
    await assert.rejects(bridge.refresh());
    assert.equal(sinkRequests, 0, "redirect target must never be requested");
    assert.equal(sinkConnections, 0, "redirect target must never be connected");
    assert.equal(listRequests, 1, "the inspected list endpoint must be requested once");
  });

  test("Codex bridge opens sockets only for literal loopback ws URLs on the discovered port", async (context) => {
    await isolate(context);
    const attempts = installOutboundSocketStub(context);
    const fixture = await startBridgeSocket("127.0.0.1");
    const ipv6Fixture = await startBridgeSocket("::1");
    let sinkConnections = 0;
    const sink = net.createServer((socket) => {
      sinkConnections++;
      socket.destroy();
    });
    context.after(async () => {
      await fixture.close();
      await ipv6Fixture.close();
      await new Promise<void>((resolve) => sink.close(() => resolve()));
    });
    await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
    const sinkPort = (sink.address() as import("node:net").AddressInfo).port;
    let targetUrl = "";
    await writeBridgeState(fixture.port);
    context.mock.method(globalThis, "fetch", async (input: unknown) => {
      if (String(input).endsWith("/json/version")) return new Response("{}");
      return new Response(
        JSON.stringify([{ type: "page", url: "app://-/index.html", webSocketDebuggerUrl: targetUrl }]),
      );
    });
    const bridge = new CodexMicroRendererBridge(() => {});
    context.after(() => bridge.close());

    for (const [name, url] of [
      ["nonlocal name", `ws://localhost:${fixture.port}/main`],
      ["nonlocal domain", `ws://example.invalid:${fixture.port}/main`],
      ["wrong port", `ws://127.0.0.1:${sinkPort}/main`],
      ["credentials", `ws://user:secret@127.0.0.1:${fixture.port}/main`],
      ["wss scheme", `wss://127.0.0.1:${fixture.port}/main`],
    ] as const) {
      targetUrl = url;
      const beforeAttempts = attempts.length;
      const beforeFixture = fixture.connections;
      const beforeSink = sinkConnections;
      let guard: NodeJS.Timeout | undefined;
      try {
        await assert.rejects(
          Promise.race([
            bridge.refresh(),
            new Promise((_, reject) => {
              guard = setTimeout(() => reject(new Error("TEST_GUARD_EXPIRED")), 2_000);
            }),
          ]),
          (error) => error instanceof Error && !error.message.includes("TEST_GUARD_EXPIRED"),
          name,
        );
      } finally {
        clearTimeout(guard);
      }
      assert.equal(attempts.length, beforeAttempts, `${name} must not open an outbound socket`);
      assert.equal(fixture.connections, beforeFixture, `${name} must not reach the fixture listener`);
      assert.equal(sinkConnections, beforeSink, `${name} must not reach the redirect sink`);
    }

    targetUrl = `ws://127.0.0.1:${fixture.port}/main`;
    assert.equal((await bridge.refresh()).slots.length, 6);
    assert.equal(fixture.connections, 1);

    targetUrl = `ws://[::1]:${ipv6Fixture.port}/main`;
    await writeBridgeState(ipv6Fixture.port);
    bridge.close();
    assert.equal((await bridge.refresh()).slots.length, 6);
    assert.equal(ipv6Fixture.connections, 1);
  });

  test("Codex bridge bounds discovery JSON and cancels unread probe bodies", async (context) => {
    await isolate(context);
    // Restore the ESM builtin bindings after the earlier mock-based bridge scenarios.
    syncBuiltinESMExports();
    let port = 0;
    let mode: "small" | "exact" | "advertised" | "chunked-overflow" = "small";
    let holdVersion = false;
    let upgrades = 0;
    const versionAborted = gate<void>();
    const listAborted = { advertised: gate<void>(), "chunked-overflow": gate<void>() };
    const responses = new Set<import("node:http").ServerResponse>();
    const targets = () => [
      {
        type: "page",
        url: "app://deck/index.html",
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}`,
      },
    ];
    const sizedTargets = (size: number) => {
      const base = JSON.stringify([{ ...targets()[0], padding: "" }]);
      const overhead = Buffer.byteLength(base);
      return base.replace('"padding":""', `"padding":"${"x".repeat(size - overhead)}"`);
    };
    const server = createServer((request, response) => {
      responses.add(response);
      response.once("close", () => responses.delete(response));
      if (request.url === "/json/version") {
        response.setHeader("Content-Type", "application/json");
        if (holdVersion) {
          response.writeHead(200, { "Content-Length": "100" });
          response.write("{");
          response.once("close", () => {
            if (!response.writableEnded) versionAborted.resolve();
          });
          return;
        }
        response.end("{}");
        return;
      }
      if (request.url !== "/json/list") {
        response.statusCode = 404;
        response.end();
        return;
      }
      if (mode === "small") {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify(targets()));
      } else if (mode === "exact") {
        const body = sizedTargets(1024 * 1024);
        response.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
        });
        response.end(body);
      } else if (mode === "advertised") {
        response.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(1024 * 1024 + 1) });
        response.flushHeaders();
        response.once("close", () => {
          if (!response.writableEnded) listAborted.advertised.resolve();
        });
      } else {
        const body = sizedTargets(1024 * 1024 + 1);
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write(body.slice(0, 512 * 1024));
        response.write(body.slice(512 * 1024));
        response.once("close", () => {
          if (!response.writableEnded) listAborted["chunked-overflow"].resolve();
        });
      }
    });
    const sockets = new WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket, head) => {
      upgrades++;
      sockets.handleUpgrade(request, socket, head, (client) => sockets.emit("connection", client));
    });
    sockets.on("connection", (socket) =>
      socket.on("message", (raw) => {
        const { id } = JSON.parse(String(raw)) as { id: number };
        socket.send(JSON.stringify({ id, result: { result: { value: createMicroSnapshot() } } }));
      }),
    );
    context.after(async () => {
      for (const response of responses) response.destroy();
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as import("node:net").AddressInfo).port;
    const stateRoot =
      process.platform === "darwin"
        ? join(process.env.HOME!, "Library", "Application Support", "AgentDeck")
        : join(process.env.LOCALAPPDATA!, "AgentDeck");
    await fsPromises.mkdir(stateRoot, { recursive: true });
    await fsPromises.writeFile(join(stateRoot, "codex-micro-bridge.json"), JSON.stringify({ port }));
    const bridge = new CodexMicroRendererBridge(() => {});
    context.after(() => bridge.close());
    const settleWithin = async (promise: Promise<void>, label: string) => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          promise,
          new Promise<void>((_, reject) => {
            timer = setTimeout(() => reject(new Error(label)), 1_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    // The status-only /json/version probe must cancel a body it never reads.
    holdVersion = true;
    assert.equal((await bridge.refresh()).slots[0]?.title, "Task 1");
    await settleWithin(versionAborted.promise, "the status probe body was not cancelled");
    holdVersion = false;

    bridge.close();
    mode = "exact";
    assert.equal((await bridge.refresh()).slots[0]?.title, "Task 1");
    assert.equal(upgrades, 2);

    bridge.close();
    mode = "advertised";
    const beforeAdvertised = upgrades;
    await assert.rejects(bridge.refresh(), /too large/);
    assert.equal(upgrades, beforeAdvertised, "an oversized advertised reply must not open a socket");
    await settleWithin(listAborted.advertised.promise, "the advertised-size body was not cancelled");

    mode = "chunked-overflow";
    await assert.rejects(bridge.refresh(), /too large/);
    assert.equal(upgrades, beforeAdvertised, "a chunked overflow must not open a socket");
    await settleWithin(listAborted["chunked-overflow"].promise, "the chunked overflow body was not cancelled");

    mode = "small";
    assert.equal((await bridge.refresh()).slots[0]?.title, "Task 1");
    assert.equal(upgrades, beforeAdvertised + 1, "a subsequent small reply must work");
  });

  for (const failure of ["callback", "throw"] as const) {
    test(`native bridge settles a ${failure === "callback" ? "failed send callback" : "synchronous send failure"} before its evaluation timeout`, async (context) => {
      await isolate(context);
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const port = address.port;
      let connections = 0;
      server.on("connection", (socket) => {
        connections++;
        socket.on("message", (raw) => {
          const { id } = JSON.parse(String(raw)) as { id: number };
          socket.send(JSON.stringify({ id, result: { result: { value: createMicroSnapshot() } } }));
        });
      });
      context.after(async () => {
        for (const socket of server.clients) socket.terminate();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });
      await mockBridgeDiscovery(context, port);
      const clientUrl = `ws://127.0.0.1:${port}/main`;
      const originalSend = WebSocket.prototype.send;
      let injected = false;
      context.mock.method(WebSocket.prototype, "send", function (this: WebSocket, ...args: unknown[]) {
        const callback = typeof args[1] === "function" ? (args[1] as (error?: Error) => void) : undefined;
        if (this.url === clientUrl && !injected) {
          injected = true;
          const failureError = new Error("INJECTED_SEND_FAILURE");
          if (failure === "throw") throw failureError;
          if (callback) queueMicrotask(() => callback(failureError));
          return;
        }
        return Reflect.apply(originalSend, this, args);
      } as typeof WebSocket.prototype.send);
      // Hold the five-second evaluation timeout: the rejection must come from
      // the failed write rather than the timer.
      const schedule = globalThis.setTimeout;
      const cancel = globalThis.clearTimeout;
      context.mock.method(globalThis, "setTimeout", ((
        callback: (...args: unknown[]) => void,
        delay?: number,
        ...args: unknown[]
      ) =>
        schedule(
          callback,
          typeof delay === "number" && delay >= 5_000 ? 2_147_483_647 : delay,
          ...args,
        ).unref()) as typeof setTimeout);
      const bridge = new CodexMicroRendererBridge(() => {});
      context.after(() => bridge.close());
      let guard: NodeJS.Timeout | undefined;
      try {
        await assert.rejects(
          Promise.race([
            bridge.refresh(),
            new Promise((_, reject) => {
              guard = schedule(() => reject(new Error("TEST_GUARD_EXPIRED")), 500);
            }),
          ]),
          (error) => error instanceof Error && error.message === "INJECTED_SEND_FAILURE",
        );
      } finally {
        if (guard) cancel(guard);
      }
      assert.equal(injected, true);
      assert.equal(connections, 1);
      const fresh = await bridge.refresh();
      assert.equal(fresh.slots[0]?.title, "Task 1");
      assert.equal(connections, 2, "the failed socket is retired before the next connection");
    });
  }

  test("native bridge ignores a late failed-send callback after reconnection", async (context) => {
    await isolate(context);
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    let connections = 0;
    let holdResponse = false;
    const responseHeld = gate<void>();
    const releaseResponse = gate<void>();
    context.after(() => releaseResponse.resolve());
    server.on("connection", (socket) => {
      connections++;
      socket.on("message", async (raw) => {
        const { id } = JSON.parse(String(raw)) as { id: number };
        if (holdResponse) {
          responseHeld.resolve();
          await releaseResponse.promise;
        }
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ id, result: { result: { value: createMicroSnapshot() } } }));
        }
      });
    });
    const intercepted = gate<void>();
    let holdSend = true;
    let heldCallback: ((error?: Error) => void) | undefined;
    const clientUrl = `ws://127.0.0.1:${port}/main`;
    const originalSend = WebSocket.prototype.send;
    context.mock.method(WebSocket.prototype, "send", function (this: WebSocket, ...args: unknown[]) {
      const callback = typeof args[1] === "function" ? (args[1] as (error?: Error) => void) : undefined;
      if (this.url === clientUrl && holdSend) {
        holdSend = false;
        heldCallback = callback;
        intercepted.resolve();
        return;
      }
      return Reflect.apply(originalSend, this, args);
    } as typeof WebSocket.prototype.send);
    await mockBridgeDiscovery(context, port);
    const bridge = new CodexMicroRendererBridge(() => {});
    context.after(async () => {
      bridge.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const first = bridge.refresh();
    await intercepted.promise;
    const firstPeer = server.clients.values().next().value;
    assert.ok(firstPeer);
    firstPeer.terminate();
    await assert.rejects(first, /getrennt|closed/i);
    assert.ok(heldCallback, "bridge writes must observe callback errors");
    const fresh = await bridge.refresh();
    assert.equal(fresh.slots[0]?.title, "Task 1");
    assert.equal(connections, 2);
    holdResponse = true;
    const inflight = bridge.refresh();
    await responseHeld.promise;
    heldCallback(new Error("LATE_SEND_FAILURE"));
    await drain();
    assert.equal(connections, 2, "a late callback must not replace the fresh socket");
    assert.equal(server.clients.size, 1, "the fresh transport stays connected");
    releaseResponse.resolve();
    const completed = await inflight;
    assert.equal(completed.slots[0]?.title, "Task 1");
  });

  test("native bridge bounds disposal of an established socket that ignores Close", async (context) => {
    await isolate(context);
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    server.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const { id } = JSON.parse(String(raw)) as { id: number };
        socket.send(JSON.stringify({ id, result: { result: { value: createMicroSnapshot() } } }));
      });
    });
    context.after(async () => {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    await mockBridgeDiscovery(context, port);
    const clientUrl = `ws://127.0.0.1:${port}/main`;
    const clientClosed = gate<void>();
    let captured = false;
    const originalSend = WebSocket.prototype.send;
    context.mock.method(WebSocket.prototype, "send", function (this: WebSocket, ...args: unknown[]) {
      if (this.url === clientUrl && !captured) {
        captured = true;
        this.once("close", () => clientClosed.resolve());
      }
      return Reflect.apply(originalSend, this, args);
    } as typeof WebSocket.prototype.send);
    const bridge = new CodexMicroRendererBridge(() => {});
    context.after(() => bridge.close());
    await bridge.refresh();
    assert.equal(captured, true);
    const peer = server.clients.values().next().value;
    assert.ok(peer);
    // A peer that stops reading never answers the closing handshake.
    (peer as unknown as { _socket: Socket })._socket.pause();
    bridge.close();
    let guard: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        clientClosed.promise,
        new Promise((_, reject) => {
          guard = setTimeout(() => reject(new Error("TEST_GUARD_EXPIRED")), 5_000);
        }),
      ]);
    } finally {
      if (guard) clearTimeout(guard);
    }
  });
}
