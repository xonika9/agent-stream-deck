import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import nodeTest, { type TestContext } from "node:test";
import { setImmediate as yieldIO } from "node:timers/promises";
import type { CodexHost } from "#agents";
import {
  OpenCodeCollector,
  type OpenCodeCollectorDependencies,
  type OpenCodeCollectorSnapshot,
  type OpenCodeConnectionHealth,
  type OpenCodeProcess,
  OpenCodeSource,
  openCodeTaskSlot,
} from "#opencode";
import { AuthenticatedOpenCodeClient } from "../src/opencode/client.js";
import { mapConcurrent } from "../src/opencode/collection-utils.js";
import {
  findOrphanedTunnels,
  reapOrphanedTunnels,
  spawnProcess,
  sshCommonArgs,
  sshTunnelArgs,
  TUNNEL_FORWARD_PLACEHOLDER,
  terminateProcessGroup,
  verifyLoopbackListenerPid,
  waitForLoopbackPort,
} from "../src/opencode/ssh.js";

// OpenCode collection is macOS-only (`shouldCollectOpenCode` returns false on Windows), so its tests skip there.
const OPENCODE_PLATFORM_SKIP = process.platform === "win32" ? "OpenCode collection runs only on macOS" : false;

function test(name: string, fn: (context: TestContext) => void | Promise<void>): void {
  void nodeTest(name, { skip: OPENCODE_PLATFORM_SKIP }, fn);
}

const SECRET = "0123456789abcdef0123456789abcdef";
const HOME = "/fixture/home";
const STATE = `${HOME}/.local/state/opencode`;
const SETTINGS = `${HOME}/Library/Application Support/ai.opencode.desktop/opencode.settings`;

type FileEntry = { body: unknown; safe?: boolean };
type CapturedRequest = {
  url: string;
  method: string;
  authorization?: string;
  contentType?: string;
  body?: string;
  signal?: AbortSignal;
};
type RouteEntry = Response | ((request: CapturedRequest) => Response | Promise<Response>);

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(JSON.stringify(value))) },
  });
}

function session(
  id: string,
  updated: number,
  input: {
    parentID?: string;
    outcome?: "succeeded" | "failed" | "interrupted";
    idle?: number;
    viewed?: number;
    title?: string;
    permissions?: unknown;
  } = {},
) {
  return {
    id,
    parentID: input.parentID,
    title: input.title ?? `PRIVATE TITLE ${id}`,
    location: { directory: `/private/${id}` },
    cost: 999,
    permissions: input.permissions,
    tokens: { input: 123 },
    outcome: input.outcome,
    time: { created: updated - 100, updated, idle: input.idle, viewed: input.viewed },
  };
}

function fixture(input: {
  files?: Record<string, FileEntry>;
  routes?: Record<string, RouteEntry>;
  now?: number | (() => number);
  processes?: OpenCodeProcess[];
  waitForTunnel?: boolean;
}) {
  const files = input.files ?? {};
  const requests: CapturedRequest[] = [];
  const processes = [...(input.processes ?? [])];
  const terminated: number[] = [];
  const intervals: number[] = [];
  const spawnCalls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; detached: boolean }> = [];
  const reaped: string[][] = [];
  const dependencies: OpenCodeCollectorDependencies = {
    homeDirectory: HOME,
    stateDirectory: STATE,
    settingsPath: SETTINGS,
    currentUid: 501,
    now: () => (typeof input.now === "function" ? input.now() : (input.now ?? 1_000_000)),
    setInterval: (_callback, milliseconds) => {
      intervals.push(milliseconds);
      return {} as NodeJS.Timeout;
    },
    clearInterval: () => undefined,
    files: {
      async list(path) {
        if (path !== STATE) return [];
        return Object.keys(files)
          .filter((file) => file.startsWith(`${STATE}/`))
          .map((file) => file.slice(STATE.length + 1));
      },
      async readSecure(path) {
        const entry = files[path];
        if (!entry) throw new Error("missing");
        if (entry.safe === false) throw new Error("unsafe");
        return Buffer.from(JSON.stringify(entry.body));
      },
    },
    async fetch(url, init) {
      const headers = new Headers(init?.headers);
      const request = {
        url,
        method: init?.method ?? "GET",
        authorization: headers.get("authorization") ?? undefined,
        contentType: headers.get("content-type") ?? undefined,
        body: typeof init?.body === "string" ? init.body : undefined,
        signal: init?.signal ?? undefined,
      };
      requests.push(request);
      const parsed = new URL(url);
      const route =
        input.routes?.[`${parsed.host}${parsed.pathname}${parsed.search}`] ??
        input.routes?.[parsed.pathname + parsed.search] ??
        input.routes?.[parsed.pathname];
      if (!route) throw new Error("unavailable");
      return typeof route === "function" ? route(request) : route.clone();
    },
    async spawn(command, args, options) {
      spawnCalls.push({ command, args: [...args], env: { ...options.env }, detached: options.detached });
      const process = processes.shift();
      if (!process) throw new Error("unexpected spawn");
      return process;
    },
    async reserveLoopbackPort() {
      return 43123;
    },
    async waitForLoopbackPort() {
      return input.waitForTunnel !== false;
    },
    // Fake tunnels and local services have no real listener for lsof to find.
    verifyTunnelListener: async () => true,
    verifyLocalPortOwner: async () => true,
    async terminateProcessGroup(process) {
      terminated.push(process.pid);
      process.kill("SIGTERM");
    },
    async reapOrphanedTunnels(templates) {
      reaped.push([...templates]);
    },
  };
  return { dependencies, requests, terminated, spawnCalls, intervals, reaped };
}

function localRegistration(extra: Record<string, unknown> = {}) {
  return {
    id: "managed",
    url: "http://127.0.0.1:4096",
    password: "fixture-password",
    version: "2.0.5",
    pid: 42,
    ...extra,
  };
}

function basicRoutes(now = 1_000_000): Record<string, RouteEntry> {
  return {
    "/api/info": ({ authorization }: { authorization?: string }) =>
      authorization ? response({ version: "2.0.5", pid: 42 }) : response({}, 401),
    "/api/session/active": response({ data: {} }),
    "/api/permission/request": response({ data: [] }),
    "/api/form": response({ data: [] }),
    "/api/session?parentID=null&order=desc&limit=100": response({
      data: [session("ses_idle", now - 100)],
      cursor: {},
    }),
  };
}

// start now establishes readiness; explicit refresh is the complete-snapshot boundary for these existing assertions.
async function startAndRefresh(collector: OpenCodeCollector) {
  await collector.start();
  return collector.refresh();
}

test("releases response bodies rejected by malformed or oversized length headers", async () => {
  for (const length of ["12x", "9"]) {
    let cancels = 0;
    let pulls = 0;
    const setup = fixture({});
    setup.dependencies.fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls++;
              controller.enqueue(new Uint8Array([123]));
            },
            cancel() {
              cancels++;
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-length": length } },
      );
    const client = new AuthenticatedOpenCodeClient(setup.dependencies);
    await assert.rejects(
      client.fetchResponse("http://127.0.0.1:4096", "/probe", undefined, 8),
      /response-size/u,
      length,
    );
    await yieldIO();
    assert.equal(cancels, 1, length);
    assert.equal(pulls, 0, `${length} does not consume a body byte`);
  }
});

test("streams valid chunked responses and cancels bodies that overflow during streaming", async () => {
  const setup = fixture({});
  const client = new AuthenticatedOpenCodeClient(setup.dependencies);
  const chunks = ["abc", "def"];
  let index = 0;
  let cancels = 0;
  setup.dependencies.fetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (index < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[index++]!));
            else controller.close();
          },
          cancel() {
            cancels++;
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { "transfer-encoding": "chunked" } },
    );
  assert.deepEqual(await client.fetchResponse("http://127.0.0.1:4096", "/probe", undefined, 6), {
    status: 200,
    body: "abcdef",
  });
  assert.equal(cancels, 0);

  let pulls = 0;
  let overflowCancels = 0;
  setup.dependencies.fetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            controller.enqueue(new TextEncoder().encode("abcde"));
          },
          cancel() {
            overflowCancels++;
          },
        },
        { highWaterMark: 0 },
      ),
    );
  await assert.rejects(client.fetchResponse("http://127.0.0.1:4096", "/probe", undefined, 8), /response-size/u);
  await yieldIO();
  assert.equal(overflowCancels, 1);
  assert.equal(pulls, 2, "streamed overflow stops without reading another chunk");
});

test("a stopped or aborted client rejects requests before fetching", async () => {
  const setup = fixture({});
  const connection = {
    connectionId: "stopped",
    endpoint: "http://127.0.0.1:4096",
    password: "fixture-password",
    version: "2.0.5",
    pid: 42,
  };
  const stopped = new AuthenticatedOpenCodeClient(setup.dependencies);
  stopped.stop();
  await assert.rejects(stopped.fetchResponse("http://127.0.0.1:4096", "/api/info", "Basic secret"), /aborted/u);
  await assert.rejects(stopped.verifyIdentity(connection), /aborted/u);

  const aborted = new AuthenticatedOpenCodeClient(setup.dependencies);
  await assert.rejects(aborted.verifyIdentity(connection, AbortSignal.abort()), /aborted/u);
  await assert.rejects(
    aborted.fetchResponse("http://127.0.0.1:4096", "/api/info", "Basic secret", 1024, {
      signal: AbortSignal.abort(),
    }),
    /aborted/u,
  );
  assert.equal(setup.requests.length, 0);
});

async function beforeDeadline<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("deadline")), milliseconds);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function pendingReadinessProbe(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onFinish: () => void,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve(false);
      onFinish();
    };
    timer = setTimeout(finish, timeoutMs);
    if (signal?.aborted) finish();
    else signal?.addEventListener("abort", finish, { once: true });
  });
}

test("shares pending ancestor reads only within one connection refresh and retries changed or failed data", async () => {
  const now = 1_000_000;
  let title = "First root";
  let fail = false;
  const children = ["ses_child1", "ses_child2", "ses_child3", "ses_child4"];
  const routes = basicRoutes(now);
  routes["/api/permission/request"] = response({ data: children.map((sessionID) => ({ sessionID })) });
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({ data: [], cursor: {} });
  for (const id of children)
    routes[`/api/session/${id}`] = response({ data: session(id, now, { parentID: "ses_parent" }) });
  routes["/api/session/ses_parent"] = async () => {
    // Let every ready child reach its parent while that response is still pending.
    await yieldIO();
    return fail ? response({}, 500) : response({ data: session("ses_parent", now, { parentID: "ses_root" }) });
  };
  routes["/api/session/ses_root"] = async () => {
    await yieldIO();
    return response({ data: session("ses_root", now, { title }) });
  };
  const setup = fixture({
    now,
    files: {
      [`${STATE}/service.one.json`]: { body: localRegistration({ id: "one" }) },
      [`${STATE}/service.two.json`]: { body: localRegistration({ id: "two", url: "http://127.0.0.1:4097" }) },
    },
    routes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  const parentReads = () =>
    setup.requests.filter((request) => new URL(request.url).pathname === "/api/session/ses_parent");
  try {
    const first = await startAndRefresh(collector);
    assert.deepEqual(
      first.connections.map((connection) => [connection.health, connection.tasks[0]?.displayTitle]),
      [
        ["ready", "First root"],
        ["ready", "First root"],
      ],
    );
    assert.deepEqual(
      parentReads()
        .map((request) => new URL(request.url).port)
        .sort(),
      ["4096", "4097"],
    );
    assert.equal(
      setup.requests.filter((request) => new URL(request.url).pathname === "/api/session/ses_root").length,
      2,
    );
    title = "Changed root";
    const changed = await collector.refresh();
    assert.deepEqual(
      changed.connections.map((connection) => connection.tasks[0]?.displayTitle),
      ["Changed root", "Changed root"],
    );
    assert.equal(parentReads().length, 4);
    fail = true;
    const failed = await collector.refresh();
    assert.deepEqual(
      failed.connections.map((connection) => [connection.health, connection.tasks]),
      [
        ["unavailable", []],
        ["unavailable", []],
      ],
    );
    fail = false;
    const recovered = await collector.refresh();
    assert.deepEqual(
      recovered.connections.map((connection) => connection.health),
      ["ready", "ready"],
    );
    assert.equal(parentReads().length, 8);
  } finally {
    await collector.stop();
  }
});

test("rejects a mismatched ancestor session identity without affecting a sibling connection", async () => {
  for (const mismatchedId of ["ses_other", "SES_PARENT"]) {
    const now = 1_000_000;
    let mismatched = true;
    const routes = basicRoutes(now);
    routes["/api/permission/request"] = response({ data: [{ sessionID: "ses_child" }] });
    routes["/api/session?parentID=null&order=desc&limit=100"] = response({ data: [], cursor: {} });
    routes["/api/session/ses_child"] = response({ data: session("ses_child", now, { parentID: "ses_parent" }) });
    routes["127.0.0.1:4096/api/session/ses_parent"] = () =>
      response({ data: session(mismatched ? mismatchedId : "ses_parent", now, { title: "Shared ancestor" }) });
    routes["/api/session/ses_parent"] = response({ data: session("ses_parent", now, { title: "Shared ancestor" }) });
    const setup = fixture({
      now,
      files: {
        [`${STATE}/service.one.json`]: { body: localRegistration({ id: "one" }) },
        [`${STATE}/service.two.json`]: { body: localRegistration({ id: "two", url: "http://127.0.0.1:4097" }) },
      },
      routes,
    });
    const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
    try {
      const first = await startAndRefresh(collector);
      assert.equal(first.connections.length, 2, mismatchedId);
      assert.equal(
        first.connections.some((connection) => connection.tasks.some((task) => task.sessionId === mismatchedId)),
        false,
        mismatchedId,
      );
      assert.deepEqual(
        first.connections
          .map(
            (connection) => [connection.health, connection.tasks.map((task) => [task.sessionId, task.status])] as const,
          )
          .sort((left, right) => left[0].localeCompare(right[0])),
        [
          ["ready", [["ses_parent", "attention"]]],
          ["unavailable", []],
        ],
        mismatchedId,
      );
      assert.equal(
        new Set(
          setup.requests
            .filter((request) => new URL(request.url).pathname === "/api/session/ses_parent")
            .map((request) => new URL(request.url).port),
        ).size,
        2,
        mismatchedId,
      );
      mismatched = false;
      const recovered = await collector.refresh();
      assert.deepEqual(
        recovered.connections.map((connection) => [
          connection.health,
          connection.tasks.map((task) => [task.sessionId, task.status]),
        ]),
        [
          ["ready", [["ses_parent", "attention"]]],
          ["ready", [["ses_parent", "attention"]]],
        ],
        mismatchedId,
      );
    } finally {
      await collector.stop();
    }
  }
});

test("shared ancestor reads retain cycle, depth and session capacity guards", async () => {
  for (const kind of ["cycle", "depth", "capacity"] as const) {
    const routes = basicRoutes();
    const children = Array.from({ length: kind === "capacity" ? 200 : 4 }, (_, index) => `ses_child${index}`);
    routes["/api/permission/request"] = response({ data: children.map((sessionID) => ({ sessionID })) });
    routes["/api/session?parentID=null&order=desc&limit=100"] = response({
      data: kind === "capacity" ? Array.from({ length: 100 }, (_, index) => session(`ses_root${index}`, 999_900)) : [],
      cursor: {},
    });
    for (const id of children)
      routes[`/api/session/${id}`] = response({
        data: session(id, 999_900, { parentID: kind === "capacity" ? "ses_root0" : "ses_parent0" }),
      });
    for (let index = 0; index < 16; index++) {
      const id = `ses_parent${index}`;
      routes[`/api/session/${id}`] = async () => {
        await yieldIO();
        return response({ data: session(id, 999_900, { parentID: kind === "cycle" ? id : `ses_parent${index + 1}` }) });
      };
    }
    const setup = fixture({ files: { [`${STATE}/service.json`]: { body: localRegistration() } }, routes });
    const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
    try {
      const snapshot = await startAndRefresh(collector);
      assert.equal(snapshot.connections[0]!.health, kind === "cycle" ? "unavailable" : "capacity-exceeded", kind);
      assert.equal(snapshot.connections[0]!.complete, false, kind);
      assert.deepEqual(
        snapshot.connections[0]!.tasks.map((task) => task.sessionId),
        kind === "capacity" ? ["ses_root0"] : [],
        kind,
      );
      assert.equal(
        setup.requests.some((request) => new URL(request.url).pathname === "/api/session/ses_parent15"),
        false,
        "the 16-level budget includes the child",
      );
      const childReads = setup.requests.filter((request) =>
        new URL(request.url).pathname.startsWith("/api/session/ses_child"),
      );
      assert.ok(
        childReads.length <= 103,
        "100 roots leave room for 100 children, with at most three already pending reads",
      );
    } finally {
      await collector.stop();
    }
  }
});

test("reuses a concurrently fetched shared ancestor at the 200-session limit without degrading health or attention", async () => {
  for (const fillerCount of [97, 98] as const) {
    const now = 1_000_000;
    const fillers = Array.from({ length: fillerCount }, (_, index) => `ses_filler${index}`);
    const totalLeaves = fillerCount + 2;
    let fetchedLeaves = 0;
    let markAllLeavesFetched = () => {};
    const allLeavesFetched = new Promise<void>((resolve) => {
      markAllLeavesFetched = resolve;
    });
    const markLeafFetched = () => {
      fetchedLeaves++;
      if (fetchedLeaves === totalLeaves) markAllLeavesFetched();
    };
    const routes = basicRoutes(now);
    routes["/api/session?parentID=null&order=desc&limit=100"] = response({
      data: Array.from({ length: 100 }, (_, index) => session(`ses_root${index}`, now - 100)),
      cursor: {},
    });
    routes["/api/session/active"] = response({
      data: Object.fromEntries(["ses_grandchild1", ...fillers].map((id) => [id, { type: "running" }])),
    });
    routes["/api/permission/request"] = response({ data: [{ sessionID: "ses_grandchild2" }] });
    for (const id of fillers) {
      routes[`/api/session/${id}`] = () => {
        markLeafFetched();
        return response({ data: session(id, now - 50, { parentID: "ses_root1" }) });
      };
    }
    routes["/api/session/ses_grandchild1"] = () => {
      markLeafFetched();
      return response({ data: session("ses_grandchild1", now - 50, { parentID: "ses_shared_parent" }) });
    };
    routes["/api/session/ses_grandchild2"] = () => {
      markLeafFetched();
      return response({ data: session("ses_grandchild2", now - 50, { parentID: "ses_shared_parent" }) });
    };
    routes["/api/session/ses_shared_parent"] = async () => {
      await allLeavesFetched;
      // Drain microtasks so every leaf is cached and both grandchildren are awaiting this shared read.
      await yieldIO();
      return response({ data: session("ses_shared_parent", now - 60, { parentID: "ses_root0" }) });
    };
    const setup = fixture({
      now,
      files: { [`${STATE}/service.json`]: { body: localRegistration() } },
      routes,
    });
    const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
    try {
      const snapshot = await startAndRefresh(collector);
      const connection = snapshot.connections[0]!;
      const parentReads = setup.requests.filter(
        (request) => new URL(request.url).pathname === "/api/session/ses_shared_parent",
      );
      assert.equal(parentReads.length, 1, `fillers=${fillerCount}`);
      if (fillerCount === 97) {
        assert.equal(connection.health, "ready");
        assert.equal(connection.complete, true);
        assert.deepEqual(
          connection.tasks.map((task) => [task.sessionId, task.status]),
          [
            ["ses_root0", "attention"],
            ["ses_root1", "working"],
          ],
        );
      } else {
        assert.equal(connection.health, "capacity-exceeded");
        assert.equal(connection.complete, false);
        assert.deepEqual(
          connection.tasks.map((task) => [task.sessionId, task.status]),
          [["ses_root1", "working"]],
        );
      }
    } finally {
      await collector.stop();
    }
  }
});

test("discovers a descriptor-approved local registration without publishing its endpoint or password", async () => {
  const setup = fixture({
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes: basicRoutes(),
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();

  assert.equal(snapshot.connections.length, 1);
  assert.equal(snapshot.connections[0]!.health, "ready");
  assert.deepEqual(snapshot.connections[0]!.tasks, []);
  assert.match(snapshot.connections[0]!.connectionId, /^oc_[A-Za-z0-9_-]+$/u);
  assert.equal(JSON.stringify(snapshot).includes("4096"), false);
  assert.equal(JSON.stringify(snapshot).includes("fixture-password"), false);
  assert.ok(
    setup.requests.every(
      (request) => request.authorization == null || !request.authorization.includes("fixture-password"),
    ),
  );
  assert.deepEqual(setup.intervals, [5_000]);
});

test("prefers api info and reuses its authenticated identity route across polls", async () => {
  const routes = basicRoutes();
  routes["/api/status"] = ({ authorization }) => (authorization ? response({}, 404) : response({}, 401));
  routes["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 42, urls: [], paths: {} }) : response({}, 401);
  const setup = fixture({
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.refresh();
  await collector.stop();

  assert.equal(snapshot.connections[0]!.health, "ready");
  const statusRequests = setup.requests.filter((request) => new URL(request.url).pathname === "/api/status");
  const infoRequests = setup.requests.filter((request) => new URL(request.url).pathname === "/api/info");
  assert.equal(statusRequests.length, 0);
  assert.deepEqual(
    infoRequests.map((request) => request.authorization === undefined),
    [true, false, false],
  );
});

test("falls back to legacy api status and reuses it across polls", async () => {
  const routes = basicRoutes();
  routes["/api/info"] = response({}, 404);
  routes["/api/status"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 42 }) : response({}, 401);
  const setup = fixture({
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.refresh();
  await collector.stop();

  assert.equal(snapshot.connections[0]!.health, "ready");
  const infoRequests = setup.requests.filter((request) => new URL(request.url).pathname === "/api/info");
  const statusRequests = setup.requests.filter((request) => new URL(request.url).pathname === "/api/status");
  assert.equal(infoRequests.length, 1);
  assert.deepEqual(
    statusRequests.map((request) => request.authorization === undefined),
    [true, false, false],
  );
});

test("reprobes the authentication boundary when a local registration changes", async () => {
  const registration = localRegistration();
  let identityPid = registration.pid;
  const routes = basicRoutes();
  routes["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: identityPid }) : response({}, 401);
  const setup = fixture({
    files: { [`${STATE}/service.json`]: { body: registration } },
    routes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  await startAndRefresh(collector);
  registration.pid = 43;
  identityPid = 43;
  await collector.refresh();
  await collector.stop();

  const infoRequests = setup.requests.filter((request) => new URL(request.url).pathname === "/api/info");
  assert.deepEqual(
    infoRequests.map((request) => request.authorization === undefined),
    [true, false, true, false],
  );
});

test("rejects unsafe, non-loopback, broad, and incompatible registrations before fetch", async () => {
  const files: Record<string, FileEntry> = {
    [`${STATE}/service.json`]: { body: localRegistration(), safe: false },
    [`${STATE}/service-bad-url.json`]: { body: localRegistration({ id: "bad-url", url: "http://example.com:4096" }) },
    [`${STATE}/service-bad-version.json`]: { body: localRegistration({ id: "bad-version", version: "" }) },
    [`${STATE}/service-bad-pid.json`]: { body: localRegistration({ id: "bad-pid", pid: 0 }) },
  };
  const setup = fixture({ files, routes: basicRoutes() });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();

  assert.deepEqual(snapshot.connections, []);
  assert.equal(setup.requests.length, 0);
});

test("accepts a future service version when the authenticated API capabilities still match", async () => {
  const routes = basicRoutes();
  routes["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.6", pid: 42 }) : response({}, 401);
  const setup = fixture({
    files: { [`${STATE}/service.json`]: { body: localRegistration({ version: "2.0.6" }) } },
    routes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();

  assert.equal(snapshot.connections[0]!.health, "ready");
});

test("rejects a stale registration when the authenticated service identity does not match", async () => {
  const routes = basicRoutes();
  routes["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.7", pid: 42 }) : response({}, 401);
  const setup = fixture({
    files: { [`${STATE}/service.json`]: { body: localRegistration({ version: "2.0.6" }) } },
    routes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();

  assert.equal(snapshot.connections[0]!.health, "incompatible");
});

test("does not send a local service credential before the authentication boundary is proven", async () => {
  const setup = fixture({
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes: { "/api/info": response({ version: "2.0.5", pid: 42 }) },
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();

  assert.equal(snapshot.connections[0]!.health, "incompatible");
  assert.deepEqual(
    setup.requests.map((request) => request.authorization),
    [undefined],
  );
});

test("sends local credentials only after verifying the loopback port belongs to the current user", async () => {
  const setup = fixture({
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes: basicRoutes(),
  });
  const verified: Array<[number, number | undefined]> = [];
  setup.dependencies.verifyLocalPortOwner = async (port, uid) => {
    verified.push([port, uid]);
    return true;
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  try {
    const snapshot = await startAndRefresh(collector);
    assert.equal(snapshot.connections[0]!.health, "ready");
    assert.ok(verified.length > 0);
    assert.ok(verified.every(([port, uid]) => port === 4096 && uid === 501));
    assert.ok(
      setup.requests.some(
        (request) => request.authorization === `Basic ${Buffer.from("opencode:fixture-password").toString("base64")}`,
      ),
    );
  } finally {
    await collector.stop();
  }
});

test("a local port owned by another user never receives Basic credentials", async () => {
  for (const failure of ["foreign", "missing", "reject"] as const) {
    const setup = fixture({
      files: { [`${STATE}/service.json`]: { body: localRegistration() } },
      routes: basicRoutes(),
    });
    const verified: number[] = [];
    setup.dependencies.verifyLocalPortOwner = async (port) => {
      verified.push(port);
      if (failure === "reject") throw new Error("lsof-failed");
      return false;
    };
    const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
    try {
      const snapshot = await startAndRefresh(collector);
      assert.equal(snapshot.connections[0]?.health, "unavailable", failure);
      assert.ok(verified.length > 0, failure);
      assert.ok(
        verified.every((port) => port === 4096),
        failure,
      );
      assert.equal(
        setup.requests.some((request) => request.authorization !== undefined),
        false,
        `${failure}: no Basic credential left the collector`,
      );
    } finally {
      await collector.stop();
    }
  }
});

test("maps active child and descendant sessions to their root task", async () => {
  const now = 2_000_000;
  const routes = basicRoutes(now);
  routes["/api/session/active"] = response({
    data: {
      ses_child: { type: "running" },
      ses_grandchild: { type: "running" },
    },
  });
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [
      session("ses_root", now - 2_000),
      session("ses_completed", now - 3_000, { outcome: "succeeded", idle: now - 3_000 }),
    ],
    cursor: {},
  });
  routes["/api/session/ses_child"] = response({ data: session("ses_child", now - 1_000, { parentID: "ses_root" }) });
  routes["/api/session/ses_grandchild"] = response({
    data: session("ses_grandchild", now - 500, { parentID: "ses_parent" }),
  });
  routes["/api/session/ses_parent"] = response({
    data: session("ses_parent", now - 800, { parentID: "ses_completed" }),
  });
  const setup = fixture({
    now,
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();

  assert.deepEqual(
    snapshot.connections[0]!.tasks.map((task) => [task.sessionId, task.status]),
    [
      ["ses_completed", "working"],
      ["ses_root", "working"],
    ],
  );
});

test("projects only sanitized roots with attention precedence and mixed active and terminal states", async () => {
  const now = 2_000_000;
  const roots = [
    session("ses_attention", now - 1_000),
    session("ses_working", now - 2_000),
    session("ses_complete", now - 3_000, { outcome: "succeeded", idle: now - 3_000 }),
    session("ses_error", now - 4_000, { outcome: "failed", idle: now - 4_000 }),
    session("ses_idle", now - 5_000),
    session("ses_interrupted", now - 6_000, { outcome: "interrupted", idle: now - 6_000 }),
  ];
  const child = session("ses_child", now - 500, { parentID: "ses_attention" });
  const setup = fixture({
    now,
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes: {
      "/api/info": ({ authorization }) => (authorization ? response({ version: "2.0.5", pid: 42 }) : response({}, 401)),
      "/api/session/active": response({
        data: { ses_working: { type: "running" }, ses_attention: { type: "running" } },
      }),
      "/api/permission/request": response({
        data: [{ id: "per_private", sessionID: "ses_child", resources: ["SECRET_RESOURCE"] }],
      }),
      "/api/form": response({
        data: [{ id: "frm_private", sessionID: "ses_attention", title: "SECRET_FORM", fields: [] }],
      }),
      "/api/session?parentID=null&order=desc&limit=100": response({ data: roots, cursor: {} }),
      "/api/session/ses_child": response({ data: child }),
    },
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();
  const tasks = snapshot.connections[0]!.tasks;

  assert.deepEqual(
    tasks.map((task) => [task.sessionId, task.status]),
    [
      ["ses_attention", "attention"],
      ["ses_error", "error"],
      ["ses_complete", "complete"],
      ["ses_working", "working"],
    ],
  );
  assert.deepEqual(
    tasks.find((task) => task.sessionId === "ses_working"),
    {
      source: "opencode",
      connectionId: tasks[0]!.connectionId,
      sessionId: "ses_working",
      label: "OpenCode 4",
      displayTitle: "PRIVATE TITLE ses_working",
      status: "working",
      workStartedAt: now - 2_100,
      workStartRevision: 0,
    },
  );
  assert.deepEqual(
    tasks.map((task) => task.displayTitle),
    [
      "PRIVATE TITLE ses_attention",
      "PRIVATE TITLE ses_error",
      "PRIVATE TITLE ses_complete",
      "PRIVATE TITLE ses_working",
    ],
  );
  assert.deepEqual(
    tasks.map((task) => task.label),
    ["OpenCode 1", "OpenCode 2", "OpenCode 3", "OpenCode 4"],
  );
  const serialized = JSON.stringify(snapshot);
  for (const privateValue of ["/private/", "SECRET_RESOURCE", "SECRET_FORM", "cost", "tokens", "location"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("marks only sessions that T3 Code started", async () => {
  const rule = (action: string, effect: string, resource = "*") => ({ action, resource, effect });
  const ask = [rule("*", "ask")];
  const cases: [string, boolean, { title?: string; permissions?: unknown }][] = [
    ["full", true, { permissions: [rule("*", "allow"), rule("t3-code-*", "deny"), rule("t3-code-id_*", "allow")] }],
    ["asking", true, { permissions: [rule("shell", "ask"), rule("edit", "ask"), rule("t3-code-*", "deny")] }],
    ["generation", true, { title: "T3 Code generateThreadTitle", permissions: ask }],
    ["plain", false, {}],
    ["own-rules", false, { permissions: [rule("*", "allow")] }],
    ["other-effect", false, { permissions: [rule("t3-code-*", "allow")] }],
    ["other-resource", false, { permissions: [rule("t3-code-*", "deny", "private")] }],
    ["title-only", false, { title: "T3 Code generateThreadTitle" }],
    ["own-title", false, { title: "T3 Code generate a report", permissions: ask }],
    ["ask-only", false, { permissions: ask }],
    ["malformed", false, { permissions: { action: "t3-code-*" } }],
    ["malformed-rule", false, { permissions: [null, "t3-code-*"] }],
  ];
  const routes = basicRoutes();
  routes["/api/session/active"] = response({
    data: Object.fromEntries(cases.map(([id]) => [id, { type: "running" }])),
  });
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: cases.map(([id, , input]) => session(id, 999_000, input)),
    cursor: {},
  });
  const setup = fixture({ files: { [`${STATE}/service.json`]: { body: localRegistration() } }, routes });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  const snapshot = await startAndRefresh(collector);
  await collector.stop();
  const tasks = snapshot.connections[0]!.tasks;
  assert.deepEqual(
    Object.fromEntries(tasks.map((task) => [task.sessionId, task.startedByT3 === true])),
    Object.fromEntries(cases.map(([id, expected]) => [id, expected])),
  );
  assert.equal(JSON.stringify(snapshot).includes("t3-code-"), false);
});

test("bounds and sanitizes titles before local rendering", async () => {
  const routes = basicRoutes();
  routes["/api/session/active"] = response({ data: { ses_title: { type: "running" } } });
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_title", 999_000, { title: `  Visible\u0000 chat\n${"界".repeat(200)}  ` })],
    cursor: {},
  });
  const setup = fixture({ files: { [`${STATE}/service.json`]: { body: localRegistration() } }, routes });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();
  const title = snapshot.connections[0]!.tasks[0]!.displayTitle;

  assert.ok(title?.startsWith("Visible chat "));
  assert.ok(Buffer.byteLength(title ?? "", "utf8") <= 256);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject or strip untrusted control characters deliberately.
  assert.doesNotMatch(title ?? "", /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u);
});

test("expires successful and failed terminal outcomes five minutes after their event", async () => {
  let now = 3_000_000;
  const routes = basicRoutes(now);
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [
      session("ses_complete", now - 299_999, { outcome: "succeeded", idle: now - 299_999 }),
      session("ses_error", now - 299_999, { outcome: "failed", idle: now - 299_999 }),
      session("ses_old", now - 300_000, { outcome: "failed", idle: now - 300_000 }),
      session("ses_viewed", now - 1_000, { outcome: "failed", idle: now - 1_000, viewed: now - 500 }),
    ],
    cursor: {},
  });
  const setup = fixture({
    now: () => now,
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const first = await startAndRefresh(collector);
  now += 1;
  const later = await collector.refresh();
  await collector.stop();

  assert.deepEqual(
    first.connections[0]!.tasks.map((task) => task.sessionId),
    ["ses_error", "ses_complete"],
  );
  assert.deepEqual(later.connections[0]!.tasks, []);
});

test("acknowledges only the current terminal result and shows a later completion again", async () => {
  const now = 3_000_000;
  let idle = now - 1_000;
  const setup = fixture({
    now,
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes: {
      ...basicRoutes(now),
      "/api/session?parentID=null&order=desc&limit=100": () =>
        response({
          data: [session("ses_ack", idle, { outcome: "succeeded", idle })],
          cursor: {},
        }),
    },
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const first = await startAndRefresh(collector);
  const task = first.connections[0]!.tasks[0]!;
  assert.equal(collector.acknowledgeTask(task.connectionId, task.sessionId, task.terminalAt!), true);
  assert.deepEqual(collector.snapshot().connections[0]!.tasks, []);

  const sameResult = await collector.refresh();
  assert.deepEqual(sameResult.connections[0]!.tasks, []);

  idle += 500;
  const nextResult = await collector.refresh();
  await collector.stop();

  assert.deepEqual(
    nextResult.connections[0]!.tasks.map((candidate) => candidate.sessionId),
    ["ses_ack"],
  );
});

test("publishes the acknowledged terminal revision through the official session view route", async () => {
  const now = 3_000_000;
  const idle = now - 1_000;
  const routes = basicRoutes(now);
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_ack", idle, { outcome: "succeeded", idle })],
    cursor: {},
  });
  routes["/api/session/ses_ack/view"] = (request) => {
    assert.equal(request.method, "POST");
    assert.notEqual(request.authorization, undefined);
    assert.equal(request.contentType, "application/json");
    assert.deepEqual(JSON.parse(request.body ?? "null"), { idle });
    return new Response(null, { status: 204 });
  };
  const setup = fixture({
    now,
    files: { [`${STATE}/service.json`]: { body: localRegistration({ version: "2.0.10" }) } },
    routes: {
      ...routes,
      "/api/info": ({ authorization }) =>
        authorization ? response({ version: "2.0.10", pid: 42 }) : response({}, 401),
    },
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const first = await startAndRefresh(collector);
  const task = first.connections[0]!.tasks[0]!;
  assert.equal(collector.acknowledgeTask(task.connectionId, task.sessionId, task.terminalAt!), true);
  assert.equal(await collector.publishTaskViewed(task.connectionId, task.sessionId), true);
  await collector.stop();

  assert.equal(setup.requests.filter((request) => new URL(request.url).pathname.endsWith("/view")).length, 1);
  assert.deepEqual(collector.snapshot().connections[0]!.tasks, []);
});

test("cancels a pending view post when its connection retires and keeps the acknowledgement dismissed", async () => {
  const now = 3_000_000;
  const idleA = now - 500;
  const idleB = now - 600;
  const routes: Record<string, RouteEntry> = {};
  for (const [port, pid, sessionId, idle] of [
    [4101, 101, "ses_a", idleA],
    [4102, 102, "ses_b", idleB],
  ] as const) {
    const prefix = `127.0.0.1:${port}`;
    routes[`${prefix}/api/info`] = ({ authorization }) =>
      authorization ? response({ version: "2.0.10", pid }) : response({}, 401);
    routes[`${prefix}/api/session/active`] = response({ data: {} });
    routes[`${prefix}/api/permission/request`] = response({ data: [] });
    routes[`${prefix}/api/form`] = response({ data: [] });
    routes[`${prefix}/api/session?parentID=null&order=desc&limit=100`] = response({
      data: [session(sessionId, idle, { outcome: "succeeded", idle })],
      cursor: {},
    });
  }
  const signals = new Map<string, AbortSignal | undefined>();
  let arriveA!: () => void;
  let arriveB!: () => void;
  const arrivedA = new Promise<void>((resolve) => {
    arriveA = resolve;
  });
  const arrivedB = new Promise<void>((resolve) => {
    arriveB = resolve;
  });
  let releaseB = () => {};
  routes["127.0.0.1:4101/api/session/ses_a/view"] = (request) => {
    signals.set("a", request.signal);
    arriveA();
    assert.equal(request.method, "POST");
    assert.equal(request.authorization, `Basic ${Buffer.from("opencode:a-password").toString("base64")}`);
    assert.deepEqual(JSON.parse(request.body ?? "null"), { idle: idleA });
    return new Promise<Response>((_, reject) => {
      const abort = () => reject(new Error("aborted"));
      if (request.signal?.aborted) abort();
      else request.signal?.addEventListener("abort", abort, { once: true });
    });
  };
  routes["127.0.0.1:4102/api/session/ses_b/view"] = (request) => {
    signals.set("b", request.signal);
    arriveB();
    assert.equal(request.authorization, `Basic ${Buffer.from("opencode:b-password").toString("base64")}`);
    assert.deepEqual(JSON.parse(request.body ?? "null"), { idle: idleB });
    return new Promise<Response>((resolve) => {
      releaseB = () => resolve(new Response(null, { status: 204 }));
    });
  };
  const files: Record<string, FileEntry> = {
    [`${STATE}/service-a.json`]: {
      body: localRegistration({
        id: "a",
        url: "http://127.0.0.1:4101",
        password: "a-password",
        version: "2.0.10",
        pid: 101,
      }),
    },
    [`${STATE}/service-b.json`]: {
      body: localRegistration({
        id: "b",
        url: "http://127.0.0.1:4102",
        password: "b-password",
        version: "2.0.10",
        pid: 102,
      }),
    },
  };
  const setup = fixture({ now, files, routes });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  let pendingA: Promise<boolean> | undefined;
  let pendingB: Promise<boolean> | undefined;
  try {
    const first = await startAndRefresh(collector);
    const taskA = first.connections
      .flatMap((connection) => connection.tasks)
      .find((task) => task.sessionId === "ses_a")!;
    const taskB = first.connections
      .flatMap((connection) => connection.tasks)
      .find((task) => task.sessionId === "ses_b")!;
    assert.equal(collector.acknowledgeTask(taskA.connectionId, taskA.sessionId, taskA.terminalAt!), true);
    assert.equal(collector.acknowledgeTask(taskB.connectionId, taskB.sessionId, taskB.terminalAt!), true);
    pendingA = collector.publishTaskViewed(taskA.connectionId, taskA.sessionId);
    pendingB = collector.publishTaskViewed(taskB.connectionId, taskB.sessionId);
    await Promise.all([arrivedA, arrivedB]);
    assert.equal(signals.get("a")?.aborted, false);
    assert.equal(signals.get("b")?.aborted, false);

    files[`${STATE}/service-a.json`]!.body = localRegistration({
      id: "a",
      url: "http://127.0.0.1:4101",
      password: "a-rotated",
      version: "2.0.10",
      pid: 101,
    });
    const after = await collector.refresh();
    assert.equal(signals.get("a")?.aborted, true);
    assert.equal(signals.get("b")?.aborted, false);
    assert.equal(await pendingA, false);
    assert.deepEqual(
      after.connections.map((connection) => [connection.health, connection.tasks]),
      [
        ["ready", []],
        ["ready", []],
      ],
    );

    releaseB();
    assert.equal(await pendingB, true);
    assert.equal(signals.get("b")?.aborted, false);
    assert.equal(
      setup.requests.filter((request) => request.url === "http://127.0.0.1:4101/api/session/ses_a/view").length,
      1,
    );
    assert.equal(
      collector
        .snapshot()
        .connections.some((connection) => connection.tasks.some((task) => task.sessionId === "ses_a")),
      false,
    );
  } finally {
    releaseB();
    await collector.stop();
    await Promise.allSettled([pendingA, pendingB]);
  }
});

test("keeps the local acknowledgement when the session view route is unavailable", async () => {
  const now = 3_000_000;
  const idle = now - 1_000;
  const routes = basicRoutes(now);
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_legacy", idle, { outcome: "failed", idle })],
    cursor: {},
  });
  routes["/api/session/ses_legacy/view"] = response({}, 404);
  const setup = fixture({
    now,
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const first = await startAndRefresh(collector);
  const task = first.connections[0]!.tasks[0]!;
  assert.equal(collector.acknowledgeTask(task.connectionId, task.sessionId, task.terminalAt!), true);
  assert.equal(await collector.publishTaskViewed(task.connectionId, task.sessionId), false);
  await collector.stop();

  assert.deepEqual(collector.snapshot().connections[0]!.tasks, []);
});

test("does not publish a synthetic view revision when OpenCode omits the idle timestamp", async () => {
  const now = 3_000_000;
  const updated = now - 1_000;
  const routes = basicRoutes(now);
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_no_idle", updated, { outcome: "succeeded" })],
    cursor: {},
  });
  routes["/api/session/ses_no_idle/view"] = new Response(null, { status: 204 });
  const setup = fixture({
    now,
    files: { [`${STATE}/service.json`]: { body: localRegistration({ version: "2.0.10" }) } },
    routes: {
      ...routes,
      "/api/info": ({ authorization }) =>
        authorization ? response({ version: "2.0.10", pid: 42 }) : response({}, 401),
    },
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const first = await startAndRefresh(collector);
  const task = first.connections[0]!.tasks[0]!;
  assert.equal(collector.acknowledgeTask(task.connectionId, task.sessionId, task.terminalAt!), true);
  assert.equal(await collector.publishTaskViewed(task.connectionId, task.sessionId), false);
  await collector.stop();

  assert.equal(
    setup.requests.some((request) => new URL(request.url).pathname.endsWith("/view")),
    false,
  );
});

test("does not acknowledge a newer terminal revision through a stale displayed assignment", async () => {
  const now = 3_000_000;
  let idle = now - 1_000;
  const setup = fixture({
    now,
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes: {
      ...basicRoutes(now),
      "/api/session?parentID=null&order=desc&limit=100": () =>
        response({
          data: [session("ses_race", idle, { outcome: "succeeded", idle })],
          cursor: {},
        }),
    },
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const first = await startAndRefresh(collector);
  const displayed = first.connections[0]!.tasks[0]!;
  idle += 500;
  const refreshed = await collector.refresh();
  const current = refreshed.connections[0]!.tasks[0]!;

  assert.notEqual(displayed.terminalAt, current.terminalAt);
  assert.equal(collector.acknowledgeTask(displayed.connectionId, displayed.sessionId, displayed.terminalAt!), false);
  assert.deepEqual(
    collector.snapshot().connections[0]!.tasks.map((task) => task.terminalAt),
    [current.terminalAt],
  );
  await collector.stop();
});

test("a delayed working press leaves a same-time completion unviewed until that completion is pressed", async () => {
  const now = 3_000_000;
  const created = now - 1_100;
  const updated = now - 1_000;
  const routes = basicRoutes(now);
  routes["/api/session/active"] = response({ data: { ses_switch: { type: "running" } } });
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_switch", updated)],
    cursor: {},
  });
  const views: unknown[] = [];
  routes["/api/session/ses_switch/view"] = (request) => {
    views.push(JSON.parse(request.body ?? "null"));
    return new Response(null, { status: 204 });
  };
  const setup = fixture({
    now,
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  const host: CodexHost = { hostId: "fixture-host", hostName: "Fixture host", platform: "darwin" };
  let releaseForeground!: () => void;
  const foregroundGate = new Promise<void>((resolve) => {
    releaseForeground = resolve;
  });
  let foregrounds = 0;
  const source = new OpenCodeSource(
    () => {},
    async () => {
      foregrounds++;
      await foregroundGate;
    },
  );
  source.openCodeCollector = collector;
  try {
    const first = await startAndRefresh(collector);
    const working = first.connections[0]!.tasks[0]!;
    assert.equal(working.status, "working");
    const workingSlot = openCodeTaskSlot(working, 0, first.observedAt, host);
    assert.equal(workingSlot.activityAt, created);

    const press = source.open(workingSlot, new AbortController().signal);
    assert.equal(foregrounds, 1, "a valid working press still foregrounds OpenCode");

    routes["/api/session/active"] = response({ data: {} });
    routes["/api/session?parentID=null&order=desc&limit=100"] = response({
      data: [session("ses_switch", updated, { outcome: "succeeded", idle: created })],
      cursor: {},
    });
    const refreshed = await collector.refresh();
    const terminal = refreshed.connections[0]!.tasks[0]!;
    assert.equal(terminal.status, "complete");
    assert.equal(terminal.terminalAt, created);
    assert.equal(terminal.terminalAt, workingSlot.activityAt);

    releaseForeground();
    assert.equal(await press, false);
    assert.deepEqual(
      collector.snapshot().connections[0]!.tasks.map((task) => [task.sessionId, task.status, task.terminalAt]),
      [["ses_switch", "complete", created]],
      "the completion remains after the delayed working press",
    );
    assert.deepEqual(views, []);
    assert.equal(
      setup.requests.some((request) => new URL(request.url).pathname.endsWith("/view")),
      false,
    );

    const terminalSlot = openCodeTaskSlot(terminal, 0, refreshed.observedAt, host);
    assert.equal(await source.open(terminalSlot, new AbortController().signal), true);
    for (let attempt = 0; attempt < 100 && views.length === 0; attempt++) await yieldIO();
    assert.deepEqual(views, [{ idle: created }]);
    assert.deepEqual(collector.snapshot().connections[0]!.tasks, []);
    assert.equal(setup.requests.filter((request) => new URL(request.url).pathname.endsWith("/view")).length, 1);
  } finally {
    releaseForeground();
    await collector.stop();
  }
});

test("an already aborted OpenCode open does not foreground", async () => {
  let foregrounds = 0;
  const source = new OpenCodeSource(
    () => {},
    async () => {
      foregrounds++;
    },
  );
  const host: CodexHost = { hostId: "fixture-host", hostName: "Fixture host", platform: "darwin" };
  const slot = openCodeTaskSlot(
    {
      source: "opencode",
      connectionId: "opaque-connection",
      sessionId: "opaque-session",
      label: "Task",
      status: "complete",
      terminalAt: 100,
    },
    0,
    100,
    host,
  );
  assert.equal(await source.open(slot, AbortSignal.abort()), false);
  assert.equal(foregrounds, 0);
});

test("keeps a healthy connection visible when another connection fails", async () => {
  const files = {
    [`${STATE}/service-a.json`]: { body: localRegistration({ id: "a", url: "http://127.0.0.1:4101", pid: 101 }) },
    [`${STATE}/service-b.json`]: { body: localRegistration({ id: "b", url: "http://127.0.0.1:4102", pid: 102 }) },
  };
  const ok = basicRoutes();
  ok["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 101 }) : response({}, 401);
  ok["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_ok", 999_000, { outcome: "succeeded", idle: 999_000 })],
    cursor: {},
  });
  const routes = Object.fromEntries(Object.entries(ok).map(([path, value]) => [`127.0.0.1:4101${path}`, value]));
  const setup = fixture({ files, routes });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();

  assert.equal(snapshot.connections.length, 2);
  assert.equal(snapshot.connections.filter((connection) => connection.health === "ready").length, 1);
  assert.equal(snapshot.connections.filter((connection) => connection.health === "unavailable").length, 1);
  assert.deepEqual(
    snapshot.connections.flatMap((connection) => connection.tasks).map((task) => task.sessionId),
    ["ses_ok"],
  );
});

test("marks a bounded root page incomplete when OpenCode reports more history", async () => {
  const routes = basicRoutes();
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_page", 999_000, { outcome: "succeeded", idle: 999_000 })],
    cursor: { next: "opaque-page" },
  });
  const setup = fixture({
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();

  assert.equal(snapshot.connections[0]!.complete, false);
  assert.equal(snapshot.connections[0]!.health, "capacity-exceeded");
  assert.deepEqual(
    snapshot.connections[0]!.tasks.map((task) => task.sessionId),
    ["ses_page"],
  );
});

test("keeps a content-free task alias stable across a missed refresh", async () => {
  let visible = true;
  const now = 1_000_000;
  const setup = fixture({
    now,
    files: { [`${STATE}/service.json`]: { body: localRegistration() } },
    routes: {
      ...basicRoutes(now),
      "/api/session?parentID=null&order=desc&limit=100": () =>
        response({
          data: visible ? [session("ses_alias", now - 1_000, { outcome: "succeeded", idle: now - 1_000 })] : [],
          cursor: {},
        }),
    },
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const first = await startAndRefresh(collector);
  visible = false;
  await collector.refresh();
  visible = true;
  const restored = await collector.refresh();
  await collector.stop();

  assert.equal(restored.connections[0]!.tasks[0]!.label, first.connections[0]!.tasks[0]!.label);
});

test("discovers a CLI-managed SSH service through bounded pair output", async () => {
  const remoteUrl = "http://127.0.0.1:4096";
  const remotePassword = "private-pair-password";
  let discoveryInput = "";
  const discovery: OpenCodeProcess = {
    pid: 7101,
    stdout: [
      `OPENCODE_SERVICE_STATUS=${remoteUrl}`,
      "OPENCODE_PAIR_BEGIN",
      `\u001b[36m  Password  ${remotePassword}\u001b[0m`,
      "OPENCODE_PAIR_END",
      "OPENCODE_PAIR_STATUS_BEGIN",
      JSON.stringify({ version: "2.0.6", pid: 88 }),
      "OPENCODE_PAIR_STATUS_END",
      "",
    ].join("\n"),
    stderr: "",
    exited: Promise.resolve(0),
    write(data) {
      discoveryInput += String(data);
    },
    end() {},
    kill() {},
  };
  const tunnel: OpenCodeProcess = {
    pid: 7102,
    stdout: "",
    stderr: "",
    exited: new Promise(() => undefined),
    write() {},
    end() {},
    kill() {},
  };
  const routes = basicRoutes();
  routes["/api/status"] = ({ authorization }) => (authorization ? response({}, 404) : response({}, 401));
  routes["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.6", pid: 88 }) : response({}, 401);
  const setup = fixture({
    files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "fedora", target: "test-host", name: "Fedora" }] } } },
    routes,
    processes: [discovery, tunnel],
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();

  assert.equal(snapshot.connections[0]!.health, "ready");
  assert.equal(JSON.stringify(snapshot).includes(remotePassword), false);
  assert.equal(JSON.stringify(setup.spawnCalls).includes(remotePassword), false);
  assert.match(discoveryInput, /"\$\{XDG_STATE_HOME:-\$HOME\/\.local\/state\}"/u);
  assert.doesNotMatch(discoveryInput, /\\\$\{/u);
  assert.match(discoveryInput, /\/api\/info/u);
});

test("cancels tunnel readiness when the owned tunnel exits early without authenticating", async () => {
  let resolveExit!: (code: number | null) => void;
  const tunnel: OpenCodeProcess = {
    pid: 7302,
    stdout: "",
    stderr: "",
    exited: new Promise((resolve) => {
      resolveExit = resolve;
    }),
    write() {},
    end() {},
    kill() {},
  };
  const setup = fixture({
    files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes: basicRoutes(),
    processes: [sshProcesses(7301, 7302)[0]!, tunnel],
  });
  let probes = 0;
  let probeSignal: AbortSignal | undefined;
  let probeStarted!: () => void;
  const probing = new Promise<void>((resolve) => {
    probeStarted = resolve;
  });
  setup.dependencies.waitForLoopbackPort = (_port, timeoutMs, signal) => {
    probes++;
    probeSignal = signal;
    probeStarted();
    return pendingReadinessProbe(timeoutMs, signal, () => undefined);
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const starting = collector.start();
    await probing;
    assert.equal(probes, 1);
    const refreshed = collector.refresh();
    resolveExit(255);
    const snapshot = await beforeDeadline(refreshed, 2_500);
    assert.equal(probeSignal?.aborted, true, "readiness probe settled through abort");
    assert.equal(snapshot.connections[0]?.health, "unavailable");
    assert.equal(setup.requests.length, 0, "no authentication after the tunnel exits");
    assert.equal(probes, 1, "no later readiness probe after settlement");
    assert.deepEqual(setup.terminated, [7302]);
    await starting;
  } finally {
    resolveExit(255);
    await collector.stop();
  }
});

test("cancels a pending tunnel readiness probe when its environment retires", async () => {
  for (const mode of ["stop", "settings"] as const) {
    let resolveExit!: (code: number | null) => void;
    const tunnel: OpenCodeProcess = {
      pid: 7312,
      stdout: "",
      stderr: "",
      exited: new Promise((resolve) => {
        resolveExit = resolve;
      }),
      write() {},
      end() {},
      kill() {},
    };
    const files: Record<string, FileEntry> = {
      [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } },
    };
    const setup = fixture({
      files,
      routes: basicRoutes(),
      processes: [sshProcesses(7311, 7312)[0]!, tunnel],
    });
    let probes = 0;
    let probeSignal: AbortSignal | undefined;
    let probeStarted!: () => void;
    const probing = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });
    let probeFinished!: () => void;
    const probeSettled = new Promise<void>((resolve) => {
      probeFinished = resolve;
    });
    setup.dependencies.waitForLoopbackPort = (_port, timeoutMs, signal) => {
      probes++;
      probeSignal = signal;
      probeStarted();
      return pendingReadinessProbe(timeoutMs, signal, probeFinished);
    };
    const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
    try {
      const starting = collector.start();
      await probing;
      assert.equal(probes, 1, mode);
      let settled: Promise<unknown>;
      if (mode === "stop") {
        settled = collector.stop();
      } else {
        files[SETTINGS]!.body = { "ssh.servers": [] };
        settled = collector.refresh();
      }
      await beforeDeadline(Promise.all([settled, probeSettled]), 2_500);
      assert.equal(probeSignal?.aborted, true, mode);
      assert.equal(setup.requests.length, 0, mode);
      assert.equal(probes, 1, mode);
      assert.deepEqual(setup.terminated, [7312], mode);
      await starting;
    } finally {
      resolveExit(255);
      await collector.stop();
    }
  }
});

test("waitForLoopbackPort releases its active probe and pending delay when aborted", async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("loopback address");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  const controller = new AbortController();
  const waiting = waitForLoopbackPort(port, 30_000, controller.signal);
  controller.abort();
  assert.equal(await beforeDeadline(waiting, 5_000), false);
});

test("a foreign listener on the tunnel port never receives the service credential", async () => {
  const setup = fixture({
    files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes: basicRoutes(),
    processes: sshProcesses(7501, 7502),
  });
  const verified: number[][] = [];
  setup.dependencies.verifyTunnelListener = async (pid, port) => {
    verified.push([pid, port]);
    return false;
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const snapshot = await startAndRefresh(collector);
    assert.equal(snapshot.connections[0]?.health, "unavailable");
    assert.deepEqual(verified, [[7502, 43123]]);
    assert.deepEqual(setup.terminated, [7502]);
    assert.deepEqual(setup.requests, []);
  } finally {
    await collector.stop();
  }
});

test("listener verification accepts only the process that owns the loopback port", async (context) => {
  if (process.platform !== "darwin") return context.skip("lsof verification runs only on macOS");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const { signal } = new AbortController();
  try {
    assert.equal(await verifyLoopbackListenerPid(process.pid, port, signal), true);
    assert.equal(await verifyLoopbackListenerPid(process.ppid, port, signal), false);
    assert.equal(await verifyLoopbackListenerPid(process.pid, port, AbortSignal.abort()), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(await verifyLoopbackListenerPid(process.pid, port, signal), false);
});

test("failing SSH discovery backs off to five minutes and resets on recovery or a changed target", async () => {
  let now = 1_000_000;
  const files: Record<string, FileEntry> = {
    [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "unreachable", name: "Fixture" }] } },
  };
  const setup = remoteFixture(files, basicRoutes());
  setup.dependencies.now = () => now;
  const spawn = setup.dependencies.spawn;
  let discoveries = 0;
  let reachable = false;
  let exitTunnel!: () => void;
  setup.dependencies.spawn = async (command, args, options) => {
    if (args.includes("-N")) {
      const tunnel = await spawn(command, args, options);
      tunnel.exited = new Promise((resolve) => {
        exitTunnel = () => resolve(255);
      });
      return tunnel;
    }
    discoveries++;
    return spawn(command, reachable ? args.filter((argument) => argument !== "unreachable") : args, options);
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  const expectRetryAfter = async (delay: number) => {
    const before = discoveries;
    now += delay - 1;
    await collector.refresh();
    assert.equal(discoveries, before, `no attempt before ${delay} ms`);
    now += 1;
    await collector.refresh();
    assert.equal(discoveries, before + 1, `one attempt after ${delay} ms`);
  };
  try {
    await startAndRefresh(collector);
    assert.equal(discoveries, 1);
    for (const delay of [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000]) await expectRetryAfter(delay);

    reachable = true;
    await expectRetryAfter(300_000);
    assert.equal(collector.snapshot().connections[0]?.health, "ready");
    exitTunnel();
    await yieldIO();
    reachable = false;
    await collector.refresh();
    await expectRetryAfter(5_000);

    const before = discoveries;
    files[SETTINGS] = { body: { "ssh.servers": [{ id: "saved", target: "other-host", name: "Fixture" }] } };
    await collector.refresh();
    assert.equal(discoveries, before + 1, "a changed target is tried at once");
    assert.equal(collector.snapshot().connections[0]?.health, "ready");
  } finally {
    await collector.stop();
  }
});

test("OpenCode source logs each connection failure once, its recovery, and reports partial failure as degraded", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "deck-opencode-health-"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  let current!: OpenCodeCollectorSnapshot;
  let changed!: () => void;
  context.mock.method(OpenCodeCollector.prototype, "start", async () => current);
  context.mock.method(OpenCodeCollector.prototype, "stop", async () => {});
  context.mock.method(OpenCodeCollector.prototype, "snapshot", () => current);
  context.mock.method(OpenCodeCollector.prototype, "subscribe", (listener: () => void) => {
    changed = listener;
    return () => {};
  });
  const logs: string[] = [];
  const source = new OpenCodeSource((message) => logs.push(message));
  const publish = (remote: OpenCodeConnectionHealth, local: OpenCodeConnectionHealth = "ready") => {
    current = {
      version: 1,
      observedAt: 1,
      connections: [
        {
          connectionId: "local",
          health: local,
          complete: local === "ready",
          observedAt: 1,
          tasks:
            local === "ready"
              ? [{ source: "opencode", connectionId: "local", sessionId: "task", label: "Task", status: "working" }]
              : [],
        },
        { connectionId: "private-remote", health: remote, complete: false, observedAt: 1, tasks: [] },
      ],
    };
  };
  const sync = () =>
    source.syncDemand(new Set(["OpenCode"] as const), { hostId: "local", hostName: "Mac", platform: "darwin" }, false);
  try {
    publish("unavailable");
    await sync();
    assert.equal(source.openCodeHealth.state, "ready", "a healthy local connection keeps its normal key status");
    assert.equal(source.openCodeSlots.length, 1, "the healthy connection keeps its tasks");
    changed();
    await sync();
    assert.deepEqual(logs, ["OpenCode connection unavailable."]);
    publish("incompatible");
    changed();
    publish("ready");
    changed();
    changed();
    assert.equal(source.openCodeHealth.state, "ready");
    publish("unavailable");
    changed();
    assert.deepEqual(logs, [
      "OpenCode connection unavailable.",
      "OpenCode connection incompatible.",
      "OpenCode connection restored.",
      "OpenCode connection unavailable.",
    ]);
    publish("unavailable", "unavailable");
    changed();
    assert.equal(source.openCodeHealth.state, "degraded", "all connections failing degrades OpenCode health");
    publish("unavailable", "ready");
    changed();
    await source.stop();
    await sync();
    assert.equal(logs.length, 7, "a restarted source reports a failure that is still there");
  } finally {
    await source.stop();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("keeps the full startup budget for a living tunnel and authenticates after readiness", async () => {
  const tunnel: OpenCodeProcess = {
    pid: 7402,
    stdout: "",
    stderr: "",
    exited: new Promise(() => undefined),
    write() {},
    end() {},
    kill() {},
  };
  const routes = basicRoutes();
  routes["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401);
  const setup = fixture({
    files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes,
    processes: [sshProcesses(7401, 7402)[0]!, tunnel],
  });
  let seenTimeout: number | undefined;
  let seenSignal: AbortSignal | undefined;
  let resolveProbe!: (ready: boolean) => void;
  let probeStarted!: () => void;
  const probing = new Promise<void>((resolve) => {
    probeStarted = resolve;
  });
  setup.dependencies.waitForLoopbackPort = (_port, timeoutMs, signal) => {
    seenTimeout = timeoutMs;
    seenSignal = signal;
    return new Promise<boolean>((resolve) => {
      resolveProbe = resolve;
      probeStarted();
    });
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const starting = collector.start();
    await probing;
    assert.equal(seenTimeout, 5_000);
    assert.equal(seenSignal?.aborted, false);
    assert.equal(setup.requests.length, 0, "no authentication before the tunnel is ready");
    const refreshed = collector.refresh();
    resolveProbe(true);
    const snapshot = await beforeDeadline(refreshed, 5_000);
    assert.equal(snapshot.connections[0]?.health, "ready");
    assert.deepEqual(
      setup.requests
        .filter((request) => new URL(request.url).pathname === "/api/info")
        .map((request) => request.authorization === undefined),
      [true, false, false],
    );
    assert.equal(seenSignal?.aborted, false);
    await starting;
  } finally {
    resolveProbe(true);
    await collector.stop();
  }
});

test("tunnel exit during the unauthenticated identity probe never sends Basic credentials", async () => {
  let resolveExit!: (code: number | null) => void;
  const tunnel: OpenCodeProcess = {
    pid: 7602,
    stdout: "",
    stderr: "",
    exited: new Promise((resolve) => {
      resolveExit = resolve;
    }),
    write() {},
    end() {},
    kill() {},
  };
  const routes = basicRoutes();
  routes["/api/info"] = async ({ authorization }) => {
    if (!authorization) {
      resolveExit(255);
      await yieldIO();
      return response({}, 401);
    }
    return response({ version: "2.0.5", pid: 77 });
  };
  const setup = fixture({
    files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes,
    processes: [sshProcesses(7601, 7602)[0]!, tunnel],
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const snapshot = await startAndRefresh(collector);
    assert.equal(snapshot.connections[0]?.health, "unavailable");
    assert.equal(
      setup.requests.some((request) => request.authorization !== undefined),
      false,
      "no authenticated request follows the tunnel exit",
    );
    assert.deepEqual(setup.terminated, [7602]);
  } finally {
    resolveExit(255);
    await collector.stop();
  }
});

test("tunnel exit during collection identity verification aborts later authenticated requests", async () => {
  const now = 3_000_000;
  const routes = basicRoutes(now);
  routes["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401);
  const processes = sshProcesses(7701, 7702);
  let resolveExit!: (code: number | null) => void;
  processes[1]!.exited = new Promise((resolve) => {
    resolveExit = resolve;
  });
  const setup = fixture({
    now,
    files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes,
    processes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const ready = await startAndRefresh(collector);
    assert.equal(ready.connections[0]?.health, "ready");
    const before = setup.requests.length;
    routes["/api/info"] = async ({ authorization }) => {
      if (!authorization) return response({}, 401);
      resolveExit(255);
      await yieldIO();
      return response({ version: "2.0.5", pid: 77 });
    };

    const after = await collector.refresh();
    assert.equal(after.connections[0]?.health, "unavailable");
    const later = setup.requests.slice(before);
    assert.equal(later.length, 1, "only the already-started identity request reaches the tunnel");
    assert.equal(new URL(later[0]!.url).pathname, "/api/info");
    assert.deepEqual(setup.terminated, [7702]);
  } finally {
    resolveExit(255);
    await collector.stop();
  }
});

test("an established tunnel that exits between polls never receives credentials on its freed port", async () => {
  const now = 3_000_000;
  const idle = now - 1_000;
  const routes = basicRoutes(now);
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_done", idle, { outcome: "succeeded", idle })],
    cursor: {},
  });
  routes["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401);
  const processes = sshProcesses(7401, 7402);
  let exitTunnel!: (code: number) => void;
  processes[1]!.exited = new Promise((resolve) => {
    exitTunnel = resolve;
  });
  const setup = fixture({
    now,
    files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes,
    processes: [...processes, ...sshProcesses(7403, 7404)],
  });
  const ports = [43123, 43124];
  setup.dependencies.reserveLoopbackPort = async () => ports.shift()!;
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const ready = await startAndRefresh(collector);
    const task = ready.connections[0]!.tasks[0]!;
    assert.equal(collector.acknowledgeTask(task.connectionId, task.sessionId, task.terminalAt!), true);
    const before = setup.requests.length;
    assert.ok(setup.requests.some((request) => request.authorization && new URL(request.url).port === "43123"));

    const published: string[] = [];
    collector.subscribe(() => published.push(collector.snapshot().connections[0]!.health));
    exitTunnel(255);
    await yieldIO();
    assert.deepEqual(published, ["unavailable"]);
    assert.deepEqual(setup.terminated, [7402], "helpers left in the tunnel's process group are cleaned up");
    assert.equal(await collector.publishTaskViewed(task.connectionId, task.sessionId), false);
    assert.equal(setup.requests.length, before, "a viewed mark must not reach the freed port");

    const recovered = await collector.refresh();
    assert.equal(recovered.connections[0]!.health, "ready");
    const later = setup.requests.slice(before);
    assert.ok(later.length > 0);
    assert.ok(later.every((request) => new URL(request.url).port === "43124"));
  } finally {
    await collector.stop();
  }
});

test("mapConcurrent propagates a parent abort signal to in-flight work and stops dispatching", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  let preAbortedCalls = 0;
  await assert.rejects(
    mapConcurrent(
      ["a", "b"],
      2,
      async () => {
        preAbortedCalls++;
      },
      preAborted.signal,
    ),
    /aborted/u,
  );
  assert.equal(preAbortedCalls, 0);

  const parent = new AbortController();
  const started: string[] = [];
  const signals = new Map<string, AbortSignal>();
  let markBothStarted!: () => void;
  const bothStarted = new Promise<void>((resolve) => {
    markBothStarted = resolve;
  });
  let releaseSecond!: () => void;
  const pending = mapConcurrent(
    ["first", "second", "third", "fourth"],
    2,
    (value, signal) => {
      started.push(value);
      signals.set(value, signal);
      if (started.length === 2) markBothStarted();
      if (value === "second") {
        return new Promise<string>((resolve) => {
          releaseSecond = () => resolve("second-done");
        });
      }
      return new Promise<string>((resolve) => {
        signal.addEventListener("abort", () => resolve("first-done"), { once: true });
      });
    },
    parent.signal,
  );
  await bothStarted;
  assert.deepEqual(started, ["first", "second"]);
  assert.equal(signals.get("first")?.aborted, false);
  assert.equal(signals.get("second")?.aborted, false);

  parent.abort();
  assert.equal(signals.get("first")?.aborted, true);
  assert.equal(signals.get("second")?.aborted, true);
  releaseSecond();
  await assert.rejects(pending, /aborted/u);
  assert.deepEqual(started, ["first", "second"]);
});

test("failing refresh aborts an in-flight SSH view post and rotates the client before freeing the tunnel", async () => {
  const now = 3_000_000;
  const idle = now - 1_000;
  let failActive = false;
  let viewSignal: AbortSignal | undefined;
  let markViewArrived!: () => void;
  const viewArrived = new Promise<void>((resolve) => {
    markViewArrived = resolve;
  });
  let releaseView: (() => void) | undefined;
  const routes = basicRoutes(now);
  routes["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401);
  routes["/api/session/active"] = () => (failActive ? response({}, 500) : response({ data: {} }));
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_done", idle, { outcome: "succeeded", idle })],
    cursor: {},
  });
  routes["/api/session/ses_done/view"] = (request) => {
    viewSignal = request.signal;
    markViewArrived();
    return new Promise<Response>((resolve, reject) => {
      releaseView = () => resolve(new Response(null, { status: 204 }));
      const abort = () => reject(new Error("aborted"));
      if (request.signal?.aborted) abort();
      else request.signal?.addEventListener("abort", abort, { once: true });
    });
  };
  const firstTunnel = sshProcesses(7411, 7412);
  let exitFirstTunnel!: (code: number | null) => void;
  firstTunnel[1]!.exited = new Promise((resolve) => {
    exitFirstTunnel = resolve;
  });
  const setup = fixture({
    now,
    files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes,
    processes: [...firstTunnel, ...sshProcesses(7413, 7414)],
  });
  const ports = [43123, 43124];
  setup.dependencies.reserveLoopbackPort = async () => ports.shift()!;
  let abortedBeforeTerminate: boolean | undefined;
  const baseTerminate = setup.dependencies.terminateProcessGroup;
  setup.dependencies.terminateProcessGroup = async (process) => {
    if (process.pid === 7412) {
      abortedBeforeTerminate = viewSignal?.aborted;
      exitFirstTunnel(null);
    }
    await baseTerminate(process);
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  let pendingView: Promise<boolean> | undefined;
  try {
    const ready = await startAndRefresh(collector);
    const task = ready.connections[0]!.tasks[0]!;
    assert.equal(collector.acknowledgeTask(task.connectionId, task.sessionId, task.terminalAt!), true);

    pendingView = collector.publishTaskViewed(task.connectionId, task.sessionId);
    await viewArrived;
    assert.equal(viewSignal?.aborted, false);

    failActive = true;
    const failed = await collector.refresh();
    assert.equal(failed.connections[0]!.health, "unavailable");
    assert.equal(abortedBeforeTerminate, true, "view post must abort before the tunnel frees its port");
    assert.equal(viewSignal?.aborted, true);
    assert.equal(await pendingView, false);
    assert.deepEqual(setup.terminated, [7412]);

    const afterFailure = setup.requests.length;
    failActive = false;
    const recovered = await collector.refresh();
    assert.equal(recovered.connections[0]!.health, "ready");
    const later = setup.requests.slice(afterFailure);
    assert.ok(later.length > 0);
    assert.ok(later.every((request) => new URL(request.url).port === "43124"));
  } finally {
    releaseView?.();
    await collector.stop();
    await Promise.allSettled([pendingView]);
  }
});

test("tunnel exit during ancestor fetches aborts in-flight requests and dispatches no further ancestors", async () => {
  const now = 3_000_000;
  let pendingChildren = false;
  const ancestorSignals = new Map<string, AbortSignal | undefined>();
  const children = ["ses_child1", "ses_child2", "ses_child3", "ses_child4", "ses_child5", "ses_child6"];
  let markFourInFlight!: () => void;
  const fourInFlight = new Promise<void>((resolve) => {
    markFourInFlight = resolve;
  });
  let releaseChild4: (() => void) | undefined;
  const routes = basicRoutes(now);
  routes["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401);
  routes["/api/permission/request"] = () =>
    response({ data: pendingChildren ? children.map((sessionID) => ({ sessionID })) : [] });
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({ data: [], cursor: {} });
  for (const id of children) {
    routes[`/api/session/${id}`] = (request) => {
      ancestorSignals.set(id, request.signal);
      if (ancestorSignals.size === 4) markFourInFlight();
      if (id === "ses_child4") {
        return new Promise<Response>((resolve) => {
          releaseChild4 = () => resolve(response({ data: session(id, now, { parentID: "ses_parent4" }) }));
        });
      }
      return new Promise<Response>((_, reject) => {
        const abort = () => reject(new Error("aborted"));
        if (request.signal?.aborted) abort();
        else request.signal?.addEventListener("abort", abort, { once: true });
      });
    };
  }
  routes["/api/session/ses_parent4"] = response({ data: session("ses_parent4", now) });

  const firstTunnel = sshProcesses(7421, 7422);
  let exitFirstTunnel!: (code: number | null) => void;
  firstTunnel[1]!.exited = new Promise((resolve) => {
    exitFirstTunnel = resolve;
  });
  const setup = fixture({
    now,
    files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes,
    processes: [...firstTunnel, ...sshProcesses(7423, 7424)],
  });
  const ports = [43123, 43124];
  setup.dependencies.reserveLoopbackPort = async () => ports.shift()!;
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const ready = await startAndRefresh(collector);
    assert.equal(ready.connections[0]!.health, "ready");

    pendingChildren = true;
    const refreshing = collector.refresh();
    await fourInFlight;
    assert.deepEqual([...ancestorSignals.keys()].sort(), ["ses_child1", "ses_child2", "ses_child3", "ses_child4"]);
    assert.ok([...ancestorSignals.values()].every((signal) => signal?.aborted === false));

    exitFirstTunnel(255);
    await yieldIO();
    assert.ok([...ancestorSignals.values()].every((signal) => signal?.aborted === true));
    releaseChild4?.();

    const failed = await refreshing;
    assert.equal(failed.connections[0]!.health, "unavailable");
    assert.deepEqual(setup.terminated, [7422]);
    assert.deepEqual(
      setup.requests
        .map((request) => new URL(request.url).pathname)
        .filter((pathname) => pathname.startsWith("/api/session/ses_"))
        .sort(),
      ["/api/session/ses_child1", "/api/session/ses_child2", "/api/session/ses_child3", "/api/session/ses_child4"],
    );

    const afterFailure = setup.requests.length;
    pendingChildren = false;
    const recovered = await collector.refresh();
    assert.equal(recovered.connections[0]!.health, "ready");
    const later = setup.requests.slice(afterFailure);
    assert.ok(later.length > 0);
    assert.ok(later.every((request) => new URL(request.url).port === "43124"));
  } finally {
    releaseChild4?.();
    exitFirstTunnel(255);
    await collector.stop();
  }
});

test("publishTaskViewed skips sending credentials when the local connection retires during port verification", async () => {
  const now = 3_000_000;
  const idle = now - 500;
  const routes = basicRoutes(now);
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_done", idle, { outcome: "succeeded", idle })],
    cursor: {},
  });
  routes["/api/session/ses_done/view"] = new Response(null, { status: 204 });
  const files: Record<string, FileEntry> = {
    [`${STATE}/service.json`]: { body: localRegistration({ password: "initial-password" }) },
  };
  const setup = fixture({ now, files, routes });
  let pauseNextVerify = false;
  let markVerifyStarted!: () => void;
  const verifyStarted = new Promise<void>((resolve) => {
    markVerifyStarted = resolve;
  });
  let releaseVerify: ((owned: boolean) => void) | undefined;
  setup.dependencies.verifyLocalPortOwner = async () => {
    if (!pauseNextVerify) return true;
    pauseNextVerify = false;
    markVerifyStarted();
    return new Promise<boolean>((resolve) => {
      releaseVerify = resolve;
    });
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  let pendingView: Promise<boolean> | undefined;
  try {
    const first = await startAndRefresh(collector);
    const task = first.connections[0]!.tasks[0]!;
    assert.equal(collector.acknowledgeTask(task.connectionId, task.sessionId, task.terminalAt!), true);

    pauseNextVerify = true;
    pendingView = collector.publishTaskViewed(task.connectionId, task.sessionId);
    await verifyStarted;

    files[`${STATE}/service.json`]!.body = localRegistration({ password: "rotated-password" });
    await collector.refresh();

    releaseVerify?.(true);
    assert.equal(await pendingView, false);
    assert.equal(setup.requests.filter((request) => new URL(request.url).pathname.endsWith("/view")).length, 0);
  } finally {
    releaseVerify?.(false);
    await collector.stop();
    await Promise.allSettled([pendingView]);
  }
});

test("terminating a process group kills members that ignore SIGTERM", async () => {
  // The grandchild holds the inherited stdout open, so the exit settles only once the whole group is gone.
  const stubborn = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1_000);';
  const grandchild = `${stubborn} console.log("ready");`;
  const child = await spawnProcess(
    process.execPath,
    [
      "-e",
      `${stubborn} require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: ["ignore", "inherit", "inherit"] });`,
    ],
    { env: { PATH: process.env.PATH }, detached: true },
  );
  try {
    const stdout = child.stdout as Readable;
    const ready = new Promise<string>((resolve) => stdout.once("data", (chunk) => resolve(String(chunk))));
    assert.equal(await beforeDeadline(ready, 10_000), "ready\n");
    await terminateProcessGroup(child);
    assert.equal(await beforeDeadline(child.exited, 10_000), null, "SIGKILL leaves no exit code");
  } finally {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
});

test("stop tears down every SSH process group", async () => {
  let tunnelKilled = false;
  const discovery: OpenCodeProcess = {
    pid: 7001,
    stdout: `OPENCODE_SERVICE_STATUS=http://0.0.0.0:4096\nOPENCODE_REGISTRATION_BEGIN\n${JSON.stringify(localRegistration({ url: "http://0.0.0.0:4096", pid: 77 }))}\nOPENCODE_REGISTRATION_END\n`,
    stderr: "",
    exited: Promise.resolve(0),
    write() {},
    end() {},
    kill() {},
  };
  const tunnel: OpenCodeProcess = {
    pid: 7002,
    stdout: "",
    stderr: "",
    exited: new Promise(() => undefined),
    write() {},
    end() {},
    kill() {
      tunnelKilled = true;
    },
  };
  const settings = { "ssh.servers": [{ id: "desktop-id", target: "test-host", name: "Private name" }] };
  const routes = basicRoutes();
  const setup = fixture({
    files: { [SETTINGS]: { body: settings } },
    routes: {
      ...routes,
      "/api/info": ({ authorization }) => (authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401)),
    },
    processes: [discovery, tunnel],
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  const snapshot = await startAndRefresh(collector);
  await collector.stop();

  assert.equal(tunnelKilled, true);
  assert.deepEqual(setup.terminated, [7002]);
  assert.equal(setup.spawnCalls.length, 2);
  assert.deepEqual(
    setup.spawnCalls.map((call) => call.command),
    ["/usr/bin/ssh", "/usr/bin/ssh"],
  );
  assert.ok(setup.spawnCalls[0]!.args.includes("BatchMode=yes"));
  assert.ok(setup.spawnCalls[1]!.args.includes("ExitOnForwardFailure=yes"));
  assert.equal(setup.spawnCalls[1]!.args.includes("ClearAllForwardings=yes"), false);
  assert.ok(setup.spawnCalls[1]!.args.some((argument) => argument.startsWith("127.0.0.1:43123:")));
  assert.equal(JSON.stringify(setup.spawnCalls).includes("fixture-password"), false);
  assert.equal(
    Object.keys(setup.spawnCalls[0]!.env).some((key) => /password|token|secret/iu.test(key)),
    false,
  );
  assert.equal(JSON.stringify(snapshot).includes("test-host"), false);
  assert.equal(JSON.stringify(snapshot).includes("Private name"), false);
});

function sshProcesses(discoveryPid: number, tunnelPid: number, servicePid = 77): OpenCodeProcess[] {
  return [
    {
      pid: discoveryPid,
      stdout: `OPENCODE_SERVICE_STATUS=http://0.0.0.0:4096\nOPENCODE_REGISTRATION_BEGIN\n${JSON.stringify(localRegistration({ url: "http://0.0.0.0:4096", pid: servicePid }))}\nOPENCODE_REGISTRATION_END\n`,
      stderr: "",
      exited: Promise.resolve(0),
      write() {},
      end() {},
      kill() {},
    },
    { pid: tunnelPid, stdout: "", stderr: "", exited: new Promise(() => undefined), write() {}, end() {}, kill() {} },
  ];
}

test("contains two deterministic stdin error events on a fake spawned discovery without leaking secrets", async (context) => {
  const remotePassword = "private-fake-ssh-password";
  const discoveryOutput = `OPENCODE_SERVICE_STATUS=http://0.0.0.0:4096\nOPENCODE_REGISTRATION_BEGIN\n${JSON.stringify(localRegistration({ url: "http://0.0.0.0:4096", password: remotePassword, pid: 77 }))}\nOPENCODE_REGISTRATION_END\n`;
  const routes = basicRoutes();
  routes["127.0.0.1:43123/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401);
  const setup = fixture({
    files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes,
  });
  setup.dependencies.spawn = spawnProcess;
  let spawnCount = 0;
  let stdinErrorsEmitted = 0;
  const writes: string[] = [];
  const spawned: string[] = [];
  context.mock.method(childProcess, "spawn", ((command: string, args: string[]) => {
    spawnCount++;
    const discovery = spawnCount === 1;
    spawned.push(command, ...args);
    const stdin = Object.assign(new EventEmitter(), {
      destroyed: false,
      writable: true,
      write(data: string, callback?: (error?: Error | null) => void) {
        writes.push(String(data));
        if (discovery) {
          queueMicrotask(() => {
            for (let index = 0; index < 2; index++) {
              stdinErrorsEmitted++;
              const error = Object.assign(new Error(`write EPIPE ${remotePassword}`), { code: "EPIPE" });
              stdin.emit("error", error);
            }
            callback?.(null);
          });
        } else callback?.(null);
        return false;
      },
      end(callback?: () => void) {
        callback?.();
        return stdin;
      },
    });
    const child = Object.assign(new EventEmitter(), {
      pid: discovery ? 7301 : 7302,
      stdin,
      stdout: Readable.from(discovery ? [Buffer.from(discoveryOutput)] : []),
      stderr: Readable.from([]),
      kill() {
        return true;
      },
    });
    queueMicrotask(() => {
      child.emit("spawn");
      if (discovery) setImmediate(() => child.emit("close", 0));
    });
    return child;
  }) as never);
  syncBuiltinESMExports();
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => {
    uncaught.push(error);
  };
  process.on("uncaughtException", onUncaught);
  try {
    const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
    try {
      const snapshot = await startAndRefresh(collector);
      await yieldIO();
      assert.equal(spawnCount, 2);
      assert.equal(stdinErrorsEmitted, 2);
      assert.equal(
        writes.some((value) => value.includes(remotePassword)),
        false,
      );
      assert.equal(
        spawned.some((value) => value.includes(remotePassword)),
        false,
      );
      assert.deepEqual(
        snapshot.connections.map((connection) => connection.health),
        ["ready"],
      );
      assert.equal(JSON.stringify(snapshot).includes(remotePassword), false);
      assert.deepEqual(uncaught, []);
    } finally {
      await collector.stop();
    }
  } finally {
    process.off("uncaughtException", onUncaught);
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("contains failed discovery stdin writes within that SSH connection", async () => {
  const remotePassword = "private-failed-write-password";
  const routes = basicRoutes();
  routes["127.0.0.1:43123/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401);
  const discovery = sshProcesses(7311, 7312)[0]!;
  discovery.write = () => {
    throw new Error(`stdin closed ${remotePassword}`);
  };
  const tunnel = sshProcesses(7311, 7312)[1]!;
  const setup = fixture({
    files: {
      [`${STATE}/service.json`]: { body: localRegistration() },
      [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } },
    },
    routes,
    processes: [discovery, tunnel],
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const snapshot = await startAndRefresh(collector);
    assert.deepEqual(snapshot.connections.map((connection) => connection.health).sort(), ["ready", "unavailable"]);
    assert.deepEqual(setup.terminated, [7311]);
    assert.equal(setup.spawnCalls.length, 1);
    assert.equal(JSON.stringify(snapshot).includes(remotePassword), false);
  } finally {
    await collector.stop();
  }
});

function backpressuredTunnelOutput(
  marker: string,
  onChunk: () => void,
  onComplete: () => void,
): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      let sent = 0;
      return {
        async next() {
          if (sent < 4) {
            sent++;
            onChunk();
            return { value: Buffer.from(`${marker}-${sent}-${"x".repeat(16 * 1024)}`), done: false };
          }
          onComplete();
          return { value: undefined, done: true };
        },
      };
    },
  };
}

test("drains backpressured tunnel stdout and stderr without storing their output", async () => {
  const stdoutMarker = "TUNNEL_STDOUT_PRIVATE";
  const stderrMarker = "TUNNEL_STDERR_PRIVATE";
  let stdoutChunks = 0;
  let stderrChunks = 0;
  let stdoutDone!: () => void;
  let stderrDone!: () => void;
  const completion = new Promise<void>((resolve) => {
    let remaining = 2;
    const finish = () => {
      remaining--;
      if (remaining === 0) resolve();
    };
    stdoutDone = finish;
    stderrDone = finish;
  });
  const processes = sshProcesses(7401, 7402);
  processes[1] = {
    pid: 7402,
    stdout: backpressuredTunnelOutput(
      stdoutMarker,
      () => stdoutChunks++,
      () => stdoutDone(),
    ),
    stderr: backpressuredTunnelOutput(
      stderrMarker,
      () => stderrChunks++,
      () => stderrDone(),
    ),
    exited: new Promise(() => undefined),
    write() {},
    end() {},
    kill() {},
  };
  const setup = fixture({
    files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes: {
      ...basicRoutes(),
      "/api/info": ({ authorization }) => (authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401)),
    },
    processes,
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  let timeout: NodeJS.Timeout | undefined;
  try {
    const snapshot = await startAndRefresh(collector);
    await Promise.race([
      completion,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("tunnel streams were not drained")), 5_000);
      }),
    ]);
    assert.equal(stdoutChunks, 4);
    assert.equal(stderrChunks, 4);
    const serialized = JSON.stringify(snapshot);
    assert.equal(serialized.includes(stdoutMarker), false);
    assert.equal(serialized.includes(stderrMarker), false);
    assert.equal(JSON.stringify(setup.spawnCalls).includes(stdoutMarker), false);
    assert.equal(JSON.stringify(setup.spawnCalls).includes(stderrMarker), false);
  } finally {
    if (timeout) clearTimeout(timeout);
    await collector.stop();
  }
});

test("SSH discovery rejects overflowing stdout and stderr without leaking credentials or spawning a tunnel", async () => {
  const remotePassword = "private-overflow-password";
  const validOutput = `OPENCODE_SERVICE_STATUS=http://0.0.0.0:4096\nOPENCODE_REGISTRATION_BEGIN\n${JSON.stringify(localRegistration({ url: "http://0.0.0.0:4096", password: remotePassword, pid: 77 }))}\nOPENCODE_REGISTRATION_END\n`;
  const cases: Array<{ label: string; stdout: string; stderr: string }> = [
    { label: "stdout", stdout: `OPENCODE_OVERFLOW ${remotePassword} ${"o".repeat(128 * 1024)}`, stderr: "" },
    { label: "stderr", stdout: validOutput, stderr: `SSH_WARNING ${remotePassword} ${"s".repeat(16 * 1024)}` },
  ];
  for (const overflow of cases) {
    const discovery: OpenCodeProcess = {
      pid: 7501,
      stdout: overflow.stdout,
      stderr: overflow.stderr,
      exited: new Promise(() => undefined),
      write() {},
      end() {},
      kill() {},
    };
    const setup = fixture({
      files: { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
      routes: basicRoutes(),
      processes: [discovery],
    });
    const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
    try {
      const snapshot = await startAndRefresh(collector);
      assert.deepEqual(
        snapshot.connections.map((connection) => connection.health),
        ["unavailable"],
        overflow.label,
      );
      assert.deepEqual(setup.terminated, [7501], overflow.label);
      assert.equal(setup.spawnCalls.length, 1, overflow.label);
      assert.equal(JSON.stringify(snapshot).includes(remotePassword), false, overflow.label);
    } finally {
      await collector.stop();
    }
  }
});

test("SSH identity replacement evicts its tunnel and rediscovers without interrupting the local source", async () => {
  let pid = 77;
  const routes = basicRoutes();
  routes["127.0.0.1:43123/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid }) : response({}, 401);
  const setup = fixture({
    files: {
      [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } },
      [`${STATE}/service.json`]: { body: localRegistration() },
    },
    routes,
    processes: [...sshProcesses(8001, 8002), ...sshProcesses(8003, 8004, 78)],
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    assert.ok((await startAndRefresh(collector)).connections.every((item) => item.health === "ready"));
    pid = 78;
    const incompatible = await collector.refresh();
    assert.deepEqual(incompatible.connections.map((item) => item.health).sort(), ["incompatible", "ready"]);
    assert.deepEqual(setup.terminated, [8002]);
    const recovered = await collector.refresh();
    assert.ok(recovered.connections.every((item) => item.health === "ready"));
    assert.equal(setup.spawnCalls.length, 4);
  } finally {
    await collector.stop();
  }
});

test("authoritative SSH settings replace changed targets and remove only their own tunnels", async () => {
  const files: Record<string, FileEntry> = {
    [SETTINGS]: {
      body: {
        "ssh.servers": [
          { id: "saved", target: "fixture-one", name: "Fixture" },
          { id: "retained", target: "fixture-retained", name: "Retained" },
        ],
      },
    },
  };
  const routes = basicRoutes();
  routes["/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401);
  const setup = fixture({
    files,
    routes,
    processes: [
      sshProcesses(8101, 8102)[0]!,
      sshProcesses(8111, 8112)[0]!,
      sshProcesses(8101, 8102)[1]!,
      sshProcesses(8111, 8112)[1]!,
      ...sshProcesses(8103, 8104),
    ],
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    await startAndRefresh(collector);
    files[SETTINGS]!.safe = false;
    await collector.refresh();
    assert.deepEqual(setup.terminated, [], "unreadable settings cannot prove removal");
    files[SETTINGS] = {
      body: {
        "ssh.servers": [
          { id: "saved", target: "fixture-two", name: "Fixture" },
          { id: "retained", target: "fixture-retained", name: "Retained" },
        ],
      },
    };
    await collector.refresh();
    assert.deepEqual(setup.terminated, [8102]);
    assert.ok(setup.spawnCalls[4]!.args.includes("fixture-two"));
    files[SETTINGS] = { body: { "ssh.servers": [{ id: "retained", target: "fixture-retained", name: "Retained" }] } };
    const retained = await collector.refresh();
    assert.equal(retained.connections.length, 1);
    assert.equal(retained.connections[0]!.health, "ready");
    assert.equal(setup.spawnCalls.length, 6);
    assert.deepEqual(setup.terminated, [8102, 8104]);
  } finally {
    await collector.stop();
  }
});

test("stop discards a late authenticated snapshot and clears the readiness polling interval", async () => {
  let arrived!: () => void;
  const arrival = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let finish!: () => void;
  const delayed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const routes = basicRoutes();
  routes["/api/session/active"] = async () => {
    arrived();
    await delayed;
    return response({ data: { ses_late: { type: "running" } } });
  };
  routes["/api/session/ses_late"] = response({ data: session("ses_late", 999_900) });
  const setup = fixture({ files: { [`${STATE}/service.json`]: { body: localRegistration() } }, routes });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  const started = collector.start();
  await arrival;
  const stopped = collector.stop();
  finish();
  await Promise.all([started, stopped]);
  assert.deepEqual(collector.snapshot(), { version: 1, observedAt: 0, connections: [] });
  assert.deepEqual(setup.intervals, [5_000]);
});

test("reaps orphaned tunnels once, using the exact command line the collector spawns", async () => {
  const settings = { "ssh.servers": [{ id: "desktop-id", target: "test-host", name: "Private name" }] };
  const routes = basicRoutes();
  const setup = fixture({
    files: { [SETTINGS]: { body: settings } },
    routes: {
      ...routes,
      "/api/info": ({ authorization }) => (authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401)),
    },
    processes: sshProcesses(7101, 7102),
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  await startAndRefresh(collector);
  await collector.refresh();
  await collector.stop();

  assert.equal(setup.reaped.length, 1);
  assert.equal(setup.reaped[0]!.length, 1);
  const tunnelCall = setup.spawnCalls[1]!;
  const forward = tunnelCall.args.find((argument) => argument.startsWith("127.0.0.1:43123:"))!;
  assert.equal(
    setup.reaped[0]![0]!.replace(TUNNEL_FORWARD_PLACEHOLDER, forward),
    [tunnelCall.command, ...tunnelCall.args].join(" "),
  );
});

test("orphan detection accepts only reparented loopback tunnels of the current user", () => {
  const template = [
    "/usr/bin/ssh",
    ...sshTunnelArgs(sshCommonArgs([]), TUNNEL_FORWARD_PLACEHOLDER, "remote-linux"),
  ].join(" ");
  const command = (forward: string, host = "remote-linux") =>
    ["/usr/bin/ssh", ...sshTunnelArgs(sshCommonArgs([]), forward, host)].join(" ");
  const ps = [
    `  101     1   501 ${command("127.0.0.1:50281:127.0.0.1:4096")}`,
    `  102     1   501 ${command("127.0.0.1:50282:[::1]:4096")}`,
    `  103  2821   501 ${command("127.0.0.1:50283:127.0.0.1:4096")}`,
    `  104     1   502 ${command("127.0.0.1:50284:127.0.0.1:4096")}`,
    `  105     1   501 ${command("127.0.0.1:50285:10.0.0.5:4096")}`,
    `  106     1   501 ${command("127.0.0.1:50286:127.0.0.1:4096", "other-host")}`,
    "  107     1   501 /usr/bin/ssh -L 127.0.0.1:50287:127.0.0.1:4096 -N remote-linux",
    `  108     1   501 ${command("0.0.0.0:50288:127.0.0.1:4096")}`,
    "garbage line",
  ].join("\n");

  assert.deepEqual(findOrphanedTunnels(ps, [template], 501), [101, 102]);
  assert.deepEqual(findOrphanedTunnels(ps, [], 501), []);
});

void nodeTest(
  "orphan reaping signals only matching process groups and falls back to the single PID",
  {
    skip: process.platform === "darwin" ? false : "orphaned tunnels are reaped only on macOS",
  },
  async (context) => {
    const args = (forward: string, host = "remote-linux") =>
      ["/usr/bin/ssh", ...sshTunnelArgs(sshCommonArgs([]), forward, host)].join(" ");
    const uid = process.getuid!();
    const listing = [
      `  401     1   ${uid} ${args("127.0.0.1:50401:127.0.0.1:4096")}`,
      `  402     1   ${uid} ${args("127.0.0.1:50402:127.0.0.1:4096")}`,
      `  403     1   ${uid} ${args("127.0.0.1:50403:127.0.0.1:4096", "other-host")}`,
      `  404   401   ${uid} ${args("127.0.0.1:50404:127.0.0.1:4096")}`,
      `  405     1   ${uid + 1} ${args("127.0.0.1:50405:127.0.0.1:4096")}`,
      `  406     1   ${uid} /usr/bin/ssh remote-linux`,
    ].join("\n");
    const commands: string[] = [];
    context.mock.method(childProcess, "execFile", ((
      command: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string) => void,
    ) => {
      commands.push(command);
      callback(null, listing);
    }) as never);
    const signals: Array<[number, string | number | undefined]> = [];
    context.mock.method(process, "kill", (pid: number, signal?: string | number) => {
      signals.push([pid, signal]);
      if (pid === -402) throw Object.assign(new Error("fixture ESRCH"), { code: "ESRCH" });
      return true;
    });
    syncBuiltinESMExports();
    try {
      await reapOrphanedTunnels([args(TUNNEL_FORWARD_PLACEHOLDER)]);
    } finally {
      context.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(commands, ["/bin/ps"]);
    assert.deepEqual(signals, [
      [-401, "SIGTERM"],
      [-402, "SIGTERM"],
      [402, "SIGTERM"],
    ]);
  },
);

test("orphan detection rejects reserved, self, overflowing, and out-of-range records", () => {
  const template = [
    "/usr/bin/ssh",
    ...sshTunnelArgs(sshCommonArgs([]), TUNNEL_FORWARD_PLACEHOLDER, "remote-linux"),
  ].join(" ");
  const command = (forward: string) =>
    ["/usr/bin/ssh", ...sshTunnelArgs(sshCommonArgs([]), forward, "remote-linux")].join(" ");
  const row = (pid: string, forward: string, ppid = "1", uid = "501") =>
    `  ${pid}   ${ppid}   ${uid} ${command(forward)}`;
  const ps = [
    row("0", "127.0.0.1:50281:127.0.0.1:4096"),
    row("1", "127.0.0.1:50282:127.0.0.1:4096"),
    row(String(process.pid), "127.0.0.1:50283:127.0.0.1:4096"),
    row("999999999999999999999", "127.0.0.1:50284:127.0.0.1:4096"),
    row("2147483648", "127.0.0.1:50285:127.0.0.1:4096"),
    row("301", "127.0.0.1:0:127.0.0.1:4096"),
    row("302", "127.0.0.1:50287:127.0.0.1:0"),
    row("303", "127.0.0.1:65536:127.0.0.1:4096"),
    row("304", "127.0.0.1:50289:127.0.0.1:65536"),
    row("305", "127.0.0.1:99999:127.0.0.1:4096"),
    row("306", "127.0.0.1:050281:127.0.0.1:4096"),
    row("307", "127.0.0.1:50291:127.0.0.1:4096", "2", "501"),
    row("308", "127.0.0.1:50292:127.0.0.1:4096", "1", "502"),
    row("309", "0.0.0.0:50293:127.0.0.1:4096"),
    row("2", "127.0.0.1:1:127.0.0.1:1"),
    row("2147483647", "127.0.0.1:65535:[::1]:65535"),
  ].join("\n");

  assert.deepEqual(findOrphanedTunnels(ps, [template], 501), [2, 2147483647]);
});

test("orphan detection matches user arguments with spaces and non-ASCII text, never control characters", () => {
  const userArgs = ["-o", "ProxyCommand=ssh -W %h:%p jump", "-i", "/Users/тест/key file"];
  const build = (forward: string, args: string[]) =>
    ["/usr/bin/ssh", ...sshTunnelArgs(sshCommonArgs(args), forward, "remote-linux")].join(" ");
  const tabbed = ["-i", "/Users/me/key\tfile"];
  const ps = [
    `  201     1   501 ${build("127.0.0.1:50301:127.0.0.1:4096", userArgs)}`,
    `  202     1   501 ${build("127.0.0.1:50302:127.0.0.1:4096", [])}`,
    `  203     1   501 ${build("127.0.0.1:50303:127.0.0.1:4096", tabbed)}`,
  ].join("\n");

  assert.deepEqual(findOrphanedTunnels(ps, [build(TUNNEL_FORWARD_PLACEHOLDER, userArgs)], 501), [201]);
  assert.deepEqual(findOrphanedTunnels(ps, [build(TUNNEL_FORWARD_PLACEHOLDER, tabbed)], 501), []);
});

test("orphan reaping is retried after a failed process listing and skipped without saved targets", async () => {
  const settings = { "ssh.servers": [{ id: "desktop-id", target: "test-host", name: "Private name" }] };
  const routes = basicRoutes();
  const setup = fixture({
    files: { [SETTINGS]: { body: settings } },
    routes: {
      ...routes,
      "/api/info": ({ authorization }) => (authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401)),
    },
    processes: sshProcesses(7201, 7202),
  });
  let calls = 0;
  setup.dependencies.reapOrphanedTunnels = async () => {
    calls++;
    if (calls === 1) throw new Error("ps-timeout");
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });

  await startAndRefresh(collector);
  await collector.refresh();
  await collector.refresh();
  await collector.stop();
  assert.equal(calls, 2);

  const empty = fixture({ files: { [SETTINGS]: { body: { "ssh.servers": [] } } }, routes: basicRoutes() });
  const idle = new OpenCodeCollector({ identitySecret: SECRET, dependencies: empty.dependencies });
  await startAndRefresh(idle);
  await idle.stop();
  assert.deepEqual(empty.reaped, []);
});

test("publishes three local cycles while SSH discovery remains held", async () => {
  let release!: () => void;
  const held = new Promise<number>((resolve) => {
    release = () => resolve(0);
  });
  let spawned!: () => void;
  const arrival = new Promise<void>((resolve) => {
    spawned = resolve;
  });
  const processes = sshProcesses(9001, 9002);
  processes[0]!.exited = held;
  const routes = basicRoutes();
  let title = "Local 1";
  routes["/api/session/active"] = response({ data: { ses_local: { type: "running" } } });
  routes["/api/session?parentID=null&order=desc&limit=100"] = () =>
    response({ data: [session("ses_local", 999_900, { title })], cursor: {} });
  routes["127.0.0.1:43123/api/info"] = ({ authorization }) =>
    authorization ? response({ version: "2.0.5", pid: 77 }) : response({}, 401);
  const setup = fixture({
    files: {
      [`${STATE}/service.json`]: { body: localRegistration() },
      [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } },
    },
    routes,
    processes,
  });
  const spawn = setup.dependencies.spawn;
  setup.dependencies.spawn = async (...args) => {
    const child = await spawn(...args);
    spawned();
    return child;
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  const started = collector.start();
  try {
    await arrival;
    await yieldIO();
    assert.equal(collector.snapshot().connections.flatMap((item) => item.tasks)[0]?.displayTitle, "Local 1");
    for (const next of ["Local 2", "Local 3"]) {
      title = next;
      void collector.refresh();
      await yieldIO();
      assert.equal(
        collector
          .snapshot()
          .connections.flatMap((item) => item.tasks)
          .find((task) => task.sessionId === "ses_local")?.displayTitle,
        next,
      );
    }
  } finally {
    release();
    await started;
    await collector.stop();
  }
});

test("own polling publishes local changes through three bounded remote stages", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  };
  const discovery = gate();
  const identity = gate();
  const collection = gate();
  const processes = sshProcesses(9101, 9102);
  processes[0]!.exited = discovery.promise.then(() => 0);
  let title = "Cycle 1";
  let now = 1_000_000;
  const stages: string[] = [];
  const routes = basicRoutes();
  routes["/api/session/active"] = response({ data: { ses_local: { type: "running" } } });
  routes["/api/session?parentID=null&order=desc&limit=100"] = () =>
    response({ data: [session("ses_local", 999_900, { title })], cursor: {} });
  routes["127.0.0.1:43123/api/info"] = async ({ authorization }) => {
    if (!authorization) return response({}, 401);
    stages.push("identity");
    await identity.promise;
    return response({ version: "2.0.5", pid: 77 });
  };
  routes["127.0.0.1:43123/api/session/active"] = async () => {
    stages.push("collection");
    await collection.promise;
    return response({ data: {} });
  };
  const setup = fixture({
    now: () => now,
    routes,
    processes,
    files: {
      [`${STATE}/service.json`]: { body: localRegistration() },
      [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } },
    },
  });
  setup.dependencies.setInterval = setInterval;
  setup.dependencies.clearInterval = clearInterval;
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  const published: string[] = [];
  const unsubscribe = collector.subscribe(() => {
    const task = collector
      .snapshot()
      .connections.flatMap((item) => item.tasks)
      .find((task) => task.sessionId === "ses_local");
    if (task?.displayTitle) published.push(task.displayTitle);
  });
  try {
    assert.deepEqual(await collector.start(), { version: 1, observedAt: 0, connections: [] });
    await yieldIO();
    assert.equal(published.at(-1), "Cycle 1");
    now += 4_500;
    context.mock.timers.tick(4_500);
    discovery.release();
    await yieldIO();
    assert.deepEqual(stages, ["identity"]);
    title = "Cycle 2";
    now += 500;
    context.mock.timers.tick(500);
    await yieldIO();
    assert.equal(published.at(-1), "Cycle 2");
    now += 4_000;
    context.mock.timers.tick(4_000);
    identity.release();
    await yieldIO();
    assert.deepEqual(stages, ["identity", "identity", "collection"]);
    title = "Cycle 3";
    now += 1_000;
    context.mock.timers.tick(1_000);
    await yieldIO();
    assert.equal(published.at(-1), "Cycle 3");
    now += 3_500;
    context.mock.timers.tick(3_500);
    collection.release();
    await yieldIO();
    assert.ok(collector.snapshot().connections.every((item) => item.health === "ready"));
  } finally {
    discovery.release();
    identity.release();
    collection.release();
    unsubscribe();
    await collector.stop();
  }
});

test("acknowledgement made during a collection remains authoritative at commit", async () => {
  const routes = basicRoutes();
  let revision = 999_900;
  let release!: () => void;
  let arrived!: () => void;
  const arrival = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let delay = false;
  routes["/api/session?parentID=null&order=desc&limit=100"] = async () => {
    const result = response({
      data: [session("ses_ack", revision, { outcome: "succeeded", idle: revision })],
      cursor: {},
    });
    if (delay) {
      arrived();
      await held;
    }
    return result;
  };
  const setup = fixture({ routes, files: { [`${STATE}/service.json`]: { body: localRegistration() } } });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const first = await startAndRefresh(collector);
    const task = first.connections[0]!.tasks[0]!;
    delay = true;
    const pending = collector.refresh();
    await arrival;
    assert.equal(collector.acknowledgeTask(task.connectionId, task.sessionId, task.terminalAt!), true);
    release();
    assert.deepEqual((await pending).connections[0]!.tasks, []);
    revision = 999_950;
    delay = false;
    assert.equal((await collector.refresh()).connections[0]!.tasks[0]?.terminalAt, 999_950);
  } finally {
    release();
    await collector.stop();
  }
});

test("replacement registration commits before the old request returns and rejects that old result", async () => {
  const routes = basicRoutes();
  let release!: () => void;
  let arrived!: () => void;
  const arrival = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const files = { [`${STATE}/service.json`]: { body: localRegistration() } };
  routes["127.0.0.1:4096/api/session/active"] = async () => {
    arrived();
    await held;
    return response({ data: { ses_old: { type: "running" } } });
  };
  routes["/api/session/active"] = response({ data: { ses_new: { type: "running" } } });
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_new", 999_900), session("ses_old", 999_900)],
    cursor: {},
  });
  const setup = fixture({ routes, files });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    await collector.start();
    await arrival;
    files[`${STATE}/service.json`]!.body = localRegistration({ url: "http://127.0.0.1:4097", password: "replacement" });
    const replaced = await collector.refresh();
    assert.deepEqual(
      replaced.connections[0]!.tasks.map((task) => task.sessionId),
      ["ses_new"],
    );
    release();
    await yieldIO();
    assert.deepEqual(
      collector.snapshot().connections[0]!.tasks.map((task) => task.sessionId),
      ["ses_new"],
    );
  } finally {
    release();
    await collector.stop();
  }
});

function remoteFixture(files: Record<string, FileEntry>, routes: Record<string, RouteEntry>) {
  const setup = fixture({ files, routes });
  let port = 4_400;
  let pid = 10_000;
  setup.dependencies.reserveLoopbackPort = async () => port++;
  setup.dependencies.spawn = async (_command, args, options) => {
    const processes = sshProcesses(pid++, pid++);
    if (args.includes("unreachable") && !args.includes("-N")) processes[0]!.exited = Promise.resolve(1);
    setup.spawnCalls.push({ command: _command, args: [...args], env: { ...options.env }, detached: options.detached });
    return processes[args.includes("-N") ? 1 : 0]!;
  };
  routes["/api/info"] = ({ authorization, url }) =>
    authorization
      ? response({ version: "2.0.5", pid: Number(new URL(url).port) >= 4_400 ? 77 : 42 })
      : response({}, 401);
  return setup;
}

test("admits seventeen sorted locals and skips SSH beyond the connection slice", async () => {
  const files: Record<string, FileEntry> = {};
  for (let index = 0; index < 18; index++) {
    files[`${STATE}/service.${String(index).padStart(2, "0")}.json`] = {
      body: localRegistration({ id: `local-${index}`, url: `http://127.0.0.1:${4_096 + index}` }),
    };
  }
  files[SETTINGS] = {
    body: {
      "ssh.servers": [
        { id: "saved", target: "fixture-host", name: "Fixture" },
        { id: "failed", target: "unreachable", name: "Unavailable" },
      ],
    },
  };
  const routes = basicRoutes();
  const setup = remoteFixture(files, routes);
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const snapshot = await startAndRefresh(collector);
    assert.equal(snapshot.connections.filter((item) => item.health === "ready").length, 17);
    assert.equal(snapshot.connections.length, 17);
    assert.equal(setup.spawnCalls.length, 0, "unadmitted SSH connections spawn neither discovery nor tunnels");
    assert.deepEqual(
      setup.requests
        .filter((request) => new URL(request.url).pathname === "/api/session/active")
        .map((request) => Number(new URL(request.url).port))
        .sort((a, b) => a - b),
      [4096, 4097, 4098, 4099, 4100, 4101, 4102, 4103, 4104, 4105, 4106, 4107, 4108, 4109, 4110, 4111, 4112],
    );
  } finally {
    await collector.stop();
  }
});

test("seventeen admitted locals do not spawn an added SSH connection", async () => {
  const files: Record<string, FileEntry> = { [SETTINGS]: { body: { "ssh.servers": [] } } };
  for (let index = 0; index < 17; index++) {
    files[`${STATE}/service.${String(index).padStart(2, "0")}.json`] = {
      body: localRegistration({ id: `local-${index}`, url: `http://127.0.0.1:${4_096 + index}` }),
    };
  }
  const setup = remoteFixture(files, basicRoutes());
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const initial = await startAndRefresh(collector);
    assert.equal(initial.connections.length, 17);
    assert.ok(initial.connections.every((item) => item.health === "ready"));
    files[SETTINGS] = { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } };
    const updated = await collector.refresh();
    assert.equal(updated.connections.length, 17);
    assert.ok(updated.connections.every((item) => item.health === "ready"));
    assert.equal(setup.spawnCalls.length, 0, "an unadmitted remote never spawns SSH discovery or a tunnel");
    assert.equal(setup.terminated.length, 0);
  } finally {
    await collector.stop();
  }
});

test("a backed-off SSH profile does not hold the last slot against a healthy SSH profile", async () => {
  const files: Record<string, FileEntry> = {
    [SETTINGS]: {
      body: {
        "ssh.servers": [
          { id: "failed", target: "unreachable", name: "Unavailable" },
          { id: "healthy", target: "fixture-host", name: "Fixture" },
        ],
      },
    },
  };
  for (let index = 0; index < 16; index++)
    files[`${STATE}/service.${String(index).padStart(2, "0")}.json`] = {
      body: localRegistration({ id: `local-${index}`, url: `http://127.0.0.1:${4_096 + index}` }),
    };
  const setup = remoteFixture(files, basicRoutes());
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const first = await startAndRefresh(collector);
    assert.equal(first.connections.filter((item) => item.health === "ready").length, 16);
    assert.equal(
      setup.spawnCalls.some((call) => call.args.includes("fixture-host")),
      false,
      "the healthy profile waits while the failing profile genuinely holds the last slot",
    );
    const spawned = setup.spawnCalls.length;
    const second = await collector.refresh();
    assert.equal(second.connections.filter((item) => item.health === "ready").length, 17);
    assert.equal(
      second.connections.some((item) => item.health === "unavailable"),
      true,
      "the backed-off profile is still unavailable",
    );
    assert.equal(setup.spawnCalls.length, spawned + 2, "the healthy profile spawns discovery and one tunnel");
    assert.ok(setup.spawnCalls.slice(spawned).every((call) => call.args.includes("fixture-host")));
  } finally {
    await collector.stop();
  }
});

test("two locals and fifteen SSH connections fill admission and skip a sixteenth SSH connection", async () => {
  const servers = Array.from({ length: 15 }, (_, index) => ({
    id: `remote-${index}`,
    target: `fixture-${index}`,
    name: "Fixture",
  }));
  const files: Record<string, FileEntry> = {
    [SETTINGS]: { body: { "ssh.servers": servers } },
    [`${STATE}/service.one.json`]: { body: localRegistration({ id: "one", url: "http://127.0.0.1:4096" }) },
    [`${STATE}/service.two.json`]: { body: localRegistration({ id: "two", url: "http://127.0.0.1:4097" }) },
  };
  const setup = remoteFixture(files, basicRoutes());
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const initial = await startAndRefresh(collector);
    assert.equal(initial.connections.length, 17);
    assert.ok(initial.connections.every((item) => item.health === "ready"));
    const spawns = setup.spawnCalls.length;
    const tunnels = setup.spawnCalls.filter((call) => call.args.includes("-N")).length;
    assert.equal(tunnels, 15);
    files[SETTINGS] = {
      body: {
        "ssh.servers": [...servers, { id: "remote-15", target: "fixture-15", name: "Fixture" }],
      },
    };
    const updated = await collector.refresh();
    assert.equal(updated.connections.length, 17);
    assert.ok(updated.connections.every((item) => item.health === "ready"));
    assert.equal(setup.spawnCalls.length, spawns, "the extra SSH connection spawns no discovery or tunnel");
    assert.equal(setup.spawnCalls.filter((call) => call.args.includes("-N")).length, 15);
  } finally {
    await collector.stop();
  }
});

test("three borrowed remote slots yield one local reserve while the other slots retain FIFO", async () => {
  const files: Record<string, FileEntry> = {
    [SETTINGS]: {
      body: {
        "ssh.servers": [0, 1, 2, 3].map((index) => ({
          id: `remote-${index}`,
          target: `fixture-${index}`,
          name: "Fixture",
        })),
      },
    },
  };
  const routes = basicRoutes();
  const events: number[] = [];
  const releases = new Map<number, () => void>();
  let active = 0;
  let maximum = 0;
  let free = false;
  routes["/api/session/active"] = async ({ url }) => {
    const port = Number(new URL(url).port);
    events.push(port);
    active++;
    maximum = Math.max(maximum, active);
    if (!free)
      await new Promise<void>((resolve) => {
        releases.set(port, resolve);
      });
    active--;
    return response({ data: {} });
  };
  const setup = remoteFixture(files, routes);
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  const release = async (port: number) => {
    releases.get(port)!();
    releases.delete(port);
    await yieldIO();
  };
  try {
    await collector.start();
    await yieldIO();
    assert.deepEqual(events, [4400, 4401, 4402], "all three slots are available to remote work without local demand");
    for (let index = 0; index < 13; index++)
      files[`${STATE}/service.${index}.json`] = {
        body: localRegistration({ id: `local-${index}`, url: `http://127.0.0.1:${4096 + index}` }),
      };
    const pending = collector.refresh();
    void collector.refresh();
    void collector.refresh();
    await yieldIO();
    assert.deepEqual(events, [4400, 4401, 4402], "local demand does not preempt the three running remote collections");
    await release(4400);
    assert.equal(events[3], 4096, "the first free slot supplies the conditional local reserve");
    await release(4401);
    assert.equal(events[4], 4403, "the second free slot takes the remote work already waiting in FIFO");
    await release(4096);
    assert.equal(events[5], 4097, "multiple local waiters progress through the single reserve");
    assert.equal(maximum, 3);
    assert.equal(setup.terminated.length, 0, "admission never kills borrowed remote work");
    free = true;
    for (const finish of releases.values()) finish();
    releases.clear();
    await pending;
    assert.equal(collector.snapshot().connections.length, 17);
    assert.equal(new Set(events).size, 17);
    assert.equal(events.length, 17, "repeated pending refreshes do not accumulate duplicate collection work");
    assert.equal(maximum, 3);
  } finally {
    free = true;
    for (const finish of releases.values()) finish();
    await collector.stop();
  }
});

test("failed batch and ancestor reads cancel siblings and hold collection capacity until settlement", async () => {
  for (const phase of ["batch", "ancestor"] as const) {
    const ports = [4096, 4097, 4098, 4099];
    const files: Record<string, FileEntry> = {};
    for (let index = 0; index < ports.length; index++)
      files[`${STATE}/service.${index}.json`] = {
        body: localRegistration({ id: `local-${index}`, url: `http://127.0.0.1:${ports[index]}` }),
      };
    files[SETTINGS] = {
      body: {
        "ssh.servers": [0, 1, 2].map((index) => ({
          id: `remote-${index}`,
          target: `fixture-${index}`,
          name: "Fixture",
        })),
      },
    };
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    const gate = () => {
      const pending = deferred();
      return { promise: pending.promise, release: pending.resolve };
    };
    const events: string[] = [];
    const aborted = new Set<string>();
    const pendingByPort = new Map<number, number>();
    let peakCollections = 0;
    const begin = (port: number) => {
      pendingByPort.set(port, (pendingByPort.get(port) ?? 0) + 1);
      peakCollections = Math.max(peakCollections, pendingByPort.size);
    };
    const end = (port: number) => {
      const remaining = (pendingByPort.get(port) ?? 1) - 1;
      if (remaining > 0) pendingByPort.set(port, remaining);
      else pendingByPort.delete(port);
    };
    const routes: Record<string, RouteEntry> = {};
    for (const port of ports)
      routes[`127.0.0.1:${port}/api/info`] = ({ authorization }) =>
        authorization ? response({ version: "2.0.5", pid: 42 }) : response({}, 401);
    const track =
      (port: number, handler: (request: CapturedRequest) => Response | Promise<Response>): RouteEntry =>
      async (request) => {
        begin(port);
        try {
          return await handler(request);
        } finally {
          end(port);
        }
      };
    const observeAbort = (request: CapturedRequest, name: string) => {
      request.signal?.addEventListener(
        "abort",
        () => {
          aborted.add(name);
          events.push(`abort:${name}`);
        },
        { once: true },
      );
    };
    const normalBatch = () => ({
      active: () => response({ data: {} }),
      permission: () => response({ data: [] }),
      form: () => response({ data: [] }),
      roots: () => response({ data: [], cursor: {} }),
    });
    const setBatch = (
      port: number,
      batch: {
        active: (request: CapturedRequest) => Response | Promise<Response>;
        permission: (request: CapturedRequest) => Response | Promise<Response>;
        form: (request: CapturedRequest) => Response | Promise<Response>;
        roots: (request: CapturedRequest) => Response | Promise<Response>;
      },
    ) => {
      routes[`127.0.0.1:${port}/api/session/active`] = track(port, batch.active);
      routes[`127.0.0.1:${port}/api/permission/request`] = track(port, batch.permission);
      routes[`127.0.0.1:${port}/api/form`] = track(port, batch.form);
      routes[`127.0.0.1:${port}/api/session?parentID=null&order=desc&limit=100`] = track(port, batch.roots);
    };
    const cleanup: Array<() => void> = [];
    const holds = new Map<string, { promise: Promise<void>; release: () => void }>();
    const hold = (name: string) => {
      const pending = gate();
      holds.set(name, pending);
      cleanup.push(pending.release);
      return pending.promise;
    };
    const arrived = new Set<string>();
    const threeCollections = deferred();
    const arrive = (name: string) => {
      arrived.add(name);
      if (arrived.size === 3) threeCollections.resolve();
    };
    for (const port of [4097, 4098]) {
      const waiting = hold(String(port));
      setBatch(port, {
        ...normalBatch(),
        active: async () => {
          arrive(String(port));
          await waiting;
          return response({ data: {} });
        },
      });
    }
    const started4099 = deferred();
    const waiting4099 = hold("4099");
    setBatch(4099, {
      ...normalBatch(),
      active: async () => {
        events.push("start:4099");
        started4099.resolve();
        await waiting4099;
        return response({ data: {} });
      },
    });
    const extraRequests: string[] = [];
    if (phase === "batch") {
      let siblingsStarted = 0;
      const siblingsReady = deferred();
      const sibling = (name: string, body: () => Response) => async (request: CapturedRequest) => {
        observeAbort(request, name);
        siblingsStarted++;
        if (siblingsStarted === 3) siblingsReady.resolve();
        await hold(name);
        return body();
      };
      setBatch(4096, {
        active: async () => {
          arrive("4096");
          await siblingsReady.promise;
          await threeCollections.promise;
          return response({}, 500);
        },
        permission: sibling("permission", () => response({ data: [] })),
        form: sibling("form", () => response({ data: [] })),
        roots: sibling("roots", () => response({ data: [], cursor: {} })),
      });
    } else {
      const children = Array.from({ length: 6 }, (_, index) => `ses_fail${index}`);
      let childrenStarted = 0;
      const childrenReady = deferred();
      for (const id of children) {
        routes[`127.0.0.1:4096/api/session/${id}`] = track(4096, async (request) => {
          if (id === "ses_fail4" || id === "ses_fail5") {
            extraRequests.push(id);
            return response({ data: session(id, 999_900) });
          }
          childrenStarted++;
          if (childrenStarted === 4) childrenReady.resolve();
          if (id === "ses_fail0") {
            await childrenReady.promise;
            return response({}, 500);
          }
          observeAbort(request, id);
          await hold(id);
          return response({ data: session(id, 999_900) });
        });
      }
      setBatch(4096, {
        ...normalBatch(),
        active: async () => {
          arrive("4096");
          await threeCollections.promise;
          return response({ data: {} });
        },
        permission: () => response({ data: children.map((sessionID) => ({ sessionID })) }),
      });
    }

    const setup = fixture({ files, routes });
    let discoverySpawns = 0;
    let activeDiscoveries = 0;
    let peakDiscoveries = 0;
    const twoDiscoveries = deferred();
    const threeDiscoveries = deferred();
    const discoveryReleases: Array<(code: number) => void> = [];
    setup.dependencies.spawn = async () => {
      discoverySpawns++;
      activeDiscoveries++;
      peakDiscoveries = Math.max(peakDiscoveries, activeDiscoveries);
      if (activeDiscoveries === 2) twoDiscoveries.resolve();
      if (discoverySpawns === 3) threeDiscoveries.resolve();
      let released = false;
      let release: (code: number) => void = () => undefined;
      const exited = new Promise<number>((resolve) => {
        release = (code) => {
          if (released) return;
          released = true;
          activeDiscoveries--;
          resolve(code);
        };
      });
      discoveryReleases.push(release);
      return {
        pid: 20_000 + discoverySpawns,
        stdout: "",
        stderr: "",
        exited,
        write() {},
        end() {},
        kill() {
          release(1);
        },
      };
    };
    const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
    try {
      await collector.start();
      await Promise.all([threeCollections.promise, twoDiscoveries.promise]);
      await yieldIO();
      assert.equal(discoverySpawns, 2, `${phase}: two SSH discoveries fill the discovery limit`);
      assert.equal(events.includes("start:4099"), false, `${phase}: a fourth collection waits for a free slot`);
      assert.equal(peakCollections, 3, `${phase}: collection peak stays at three`);

      const siblings = phase === "batch" ? ["permission", "form", "roots"] : ["ses_fail1", "ses_fail2", "ses_fail3"];
      for (const name of siblings) assert.equal(aborted.has(name), true, `${phase}: ${name} is cancelled`);
      assert.equal(events.includes("start:4099"), false, `${phase}: no slot reuse before sibling settlement`);

      if (phase === "batch") {
        const before = setup.requests.filter((request) => new URL(request.url).port === "4096").length;
        holds.get("permission")!.release();
        await yieldIO();
        assert.equal(
          events.includes("start:4099"),
          false,
          `${phase}: one settled sibling alone does not return capacity`,
        );
        holds.get("form")!.release();
        await yieldIO();
        assert.equal(events.includes("start:4099"), false, `${phase}: capacity waits for every sibling`);
        assert.equal(
          setup.requests.filter((request) => new URL(request.url).port === "4096").length,
          before,
          `${phase}: failed group starts no further reads`,
        );
        holds.get("roots")!.release();
      } else {
        holds.get("ses_fail1")!.release();
        await yieldIO();
        assert.deepEqual(extraRequests, [], `${phase}: no new ancestor read starts after one fails`);
        assert.equal(events.includes("start:4099"), false, `${phase}: remaining siblings still hold capacity`);
        holds.get("ses_fail2")!.release();
        await yieldIO();
        assert.equal(events.includes("start:4099"), false, `${phase}: capacity waits for every sibling`);
        holds.get("ses_fail3")!.release();
      }
      await started4099.promise;
      const start = events.indexOf("start:4099");
      for (const name of siblings) {
        const cancelledAt = events.indexOf(`abort:${name}`);
        assert.ok(cancelledAt >= 0 && cancelledAt < start, `${phase}: cancellation precedes reuse for ${name}`);
      }
      assert.equal(peakCollections, 3, `${phase}: collection cap remains three`);
      discoveryReleases[0]!(1);
      await threeDiscoveries.promise;
      assert.equal(discoverySpawns, 3, `${phase}: the freed discovery slot starts the third server`);
      assert.equal(peakDiscoveries, 2, `${phase}: discovery cap remains two`);
    } finally {
      for (const release of cleanup) release();
      for (const release of discoveryReleases) release(1);
      await collector.stop();
    }
  }
});

test("late SSH children and the old stop cannot affect a restarted generation", async () => {
  const routes = basicRoutes();
  const files: Record<string, FileEntry> = {
    [`${STATE}/service.json`]: { body: localRegistration() },
    [SETTINGS]: {
      body: {
        "ssh.servers": [0, 1].map((index) => ({ id: `saved-${index}`, target: `old-${index}`, name: "Fixture" })),
      },
    },
  };
  const setup = remoteFixture(files, routes);
  const spawn = setup.dependencies.spawn;
  const late: Array<{ release(): void; child: OpenCodeProcess }> = [];
  setup.dependencies.spawn = async (...args) => {
    const child = await spawn(...args);
    if (args[1].some((argument) => /^old-/u.test(argument))) {
      await new Promise<void>((resolve) => {
        late.push({ release: resolve, child });
      });
    }
    return child;
  };
  const timers = new Set<NodeJS.Timeout>();
  setup.dependencies.setInterval = () => {
    const timer = {} as NodeJS.Timeout;
    timers.add(timer);
    return timer;
  };
  setup.dependencies.clearInterval = (timer) => {
    timers.delete(timer);
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    await collector.start();
    await yieldIO();
    assert.equal(late.length, 2, "the global SSH discovery limit is two");
    const stopped = collector.stop();
    files[SETTINGS] = { body: { "ssh.servers": [{ id: "saved-0", target: "new-target", name: "Fixture" }] } };
    await collector.start();
    const current = collector.refresh();
    await yieldIO();
    assert.equal(late.length, 2, "old executing discoveries retain their capacity until they finish");
    assert.equal(
      collector.snapshot().connections[0]?.health,
      "ready",
      "local collection progresses in the new generation",
    );
    for (const item of late) item.release();
    await Promise.all([stopped, current]);
    assert.equal(timers.size, 1, "the old stop does not clear the new generation's timer");
    assert.ok(
      late.every((item) => setup.terminated.includes(item.child.pid)),
      "late old children are reaped",
    );
    assert.equal(collector.snapshot().connections.length, 2);
    assert.ok(collector.snapshot().connections.every((item) => item.health === "ready"));
  } finally {
    for (const item of late) item.release();
    await collector.stop();
    assert.equal(timers.size, 0);
  }
});

test("sixteen local waiters share one reserve and cannot requeue ahead of a waiting remote", async () => {
  const files: Record<string, FileEntry> = {
    [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } },
  };
  for (let index = 0; index < 16; index++)
    files[`${STATE}/service.${String(index).padStart(2, "0")}.json`] = {
      body: localRegistration({ id: `local-${index}`, url: `http://127.0.0.1:${4096 + index}` }),
    };
  const routes = basicRoutes();
  const events: number[] = [];
  const releases = new Map<number, () => void>();
  let free = false;
  routes["/api/session/active"] = async ({ url }) => {
    const port = Number(new URL(url).port);
    events.push(port);
    if (!free)
      await new Promise<void>((resolve) => {
        releases.set(port, resolve);
      });
    return response({ data: {} });
  };
  const setup = remoteFixture(files, routes);
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    await collector.start();
    await yieldIO();
    assert.deepEqual(events, [4096, 4097, 4098]);
    releases.get(4097)!();
    releases.delete(4097);
    await yieldIO();
    assert.equal(events.at(-1), 4099);
    // The completed local joins behind the remote, while its neighbours still wait.
    const requeued = collector.refresh();
    await yieldIO();
    for (let index = 3; index < 16; index++) {
      const port = 4096 + index;
      releases.get(port)!();
      releases.delete(port);
      await yieldIO();
    }
    assert.equal(events.at(-1), 4400, "FIFO reaches the remote before the completed local re-enters");
    assert.equal(events.filter((port) => port === 4097).length, 1);
    free = true;
    for (const finish of releases.values()) finish();
    releases.clear();
    await requeued;
    assert.equal(events.filter((port) => port === 4097).length, 2);
    assert.equal(collector.snapshot().connections.length, 17);
  } finally {
    free = true;
    for (const finish of releases.values()) finish();
    await collector.stop();
  }
});

test("a pending environment retains its timestamp and a successful empty result clears only itself", async () => {
  const routes = basicRoutes();
  routes["/api/session/active"] = response({ data: { ses_work: { type: "running" } } });
  routes["/api/session?parentID=null&order=desc&limit=100"] = response({
    data: [session("ses_work", 999_900)],
    cursor: {},
  });
  let now = 1_000_000;
  const setup = fixture({
    now: () => now,
    routes,
    files: {
      [`${STATE}/service.one.json`]: { body: localRegistration({ id: "one" }) },
      [`${STATE}/service.two.json`]: { body: localRegistration({ id: "two", url: "http://127.0.0.1:4097" }) },
    },
  });
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await startAndRefresh(collector);
    const previous = collector.snapshot().connections;
    const updates: Array<[number, number[]]> = [];
    const unsubscribe = collector.subscribe(() => {
      const snapshot = collector.snapshot();
      updates.push([
        snapshot.connections.flatMap((item) => item.tasks).length,
        snapshot.connections.map((item) => item.observedAt).sort(),
      ]);
    });
    routes["127.0.0.1:4097/api/session/active"] = async () => {
      await held;
      return response({ data: {} });
    };
    routes["127.0.0.1:4097/api/session?parentID=null&order=desc&limit=100"] = response({ data: [], cursor: {} });
    now = 1_005_000;
    const pending = collector.refresh();
    await yieldIO();
    assert.equal(collector.snapshot().connections.flatMap((item) => item.tasks).length, 2);
    assert.deepEqual(
      collector
        .snapshot()
        .connections.map((item) => item.observedAt)
        .sort(),
      [1_000_000, 1_005_000],
    );
    assert.ok(
      previous.every((item) => item.observedAt === 1_000_000),
      "previous whole snapshots remain immutable",
    );
    release();
    const finished = await pending;
    assert.equal(finished.connections.flatMap((item) => item.tasks).length, 1);
    assert.ok(finished.connections.every((item) => item.health === "ready"));
    assert.deepEqual(updates, [
      [2, [1_000_000, 1_005_000]],
      [1, [1_005_000, 1_005_000]],
    ]);
    unsubscribe();
    await collector.refresh();
    assert.equal(updates.length, 2, "unsubscribe stops further committed-snapshot notifications");
  } finally {
    release();
    await collector.stop();
  }
});

test("stop waits for owned tunnel termination after child registry cleanup", async () => {
  const routes = basicRoutes();
  const setup = remoteFixture(
    { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes,
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let terminating!: () => void;
  const arrival = new Promise<void>((resolve) => {
    terminating = resolve;
  });
  setup.dependencies.terminateProcessGroup = async () => {
    terminating();
    await held;
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    await startAndRefresh(collector);
    let stopped = false;
    const pending = collector.stop().then(() => {
      stopped = true;
    });
    await arrival;
    await yieldIO();
    assert.equal(
      stopped,
      false,
      "stop owns the in-progress teardown even after the child is detached from its registry",
    );
    release();
    await pending;
    assert.equal(stopped, true);
  } finally {
    release();
    await collector.stop();
  }
});

test("failed settings read preserves existing SSH connection and tunnel", async () => {
  const routes = basicRoutes();
  const setup = remoteFixture(
    { [SETTINGS]: { body: { "ssh.servers": [{ id: "saved", target: "fixture-host", name: "Fixture" }] } } },
    routes,
  );
  let failSettings = false;
  const originalReadSecure = setup.dependencies.files.readSecure;
  setup.dependencies.files.readSecure = async (path, ...rest) => {
    if (failSettings && path === SETTINGS) throw new Error("transient settings read failure");
    return originalReadSecure(path, ...rest);
  };
  let terminated = 0;
  const originalTerminate = setup.dependencies.terminateProcessGroup;
  setup.dependencies.terminateProcessGroup = async (child) => {
    terminated++;
    return originalTerminate(child);
  };
  const collector = new OpenCodeCollector({ identitySecret: SECRET, dependencies: setup.dependencies });
  try {
    const first = await startAndRefresh(collector);
    assert.equal(first.connections.length, 1);
    assert.equal(first.connections[0]?.health, "ready");
    failSettings = true;
    const second = await collector.refresh();
    assert.equal(second.connections.length, 1);
    assert.equal(second.connections[0]?.health, "ready");
    assert.equal(terminated, 0);
  } finally {
    await collector.stop();
  }
});
