import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, mkdir, readFile, rename, stat, symlink, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { WebSocketServer } from "ws";
import { t3SshRequest } from "#t3code";
import { REMOTE_SHELL_READER } from "../src/t3code/remote-shell.js";
import { REMOTE_USAGE_READER } from "../src/t3code/remote-usage.js";

test("remote Python reader filters growing history before SSH and fails closed on invalid snapshots", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-python-"));
  const now = Date.now();
  const iso = (offset = 0) => new Date(now + offset).toISOString();
  const thread = (id: string, status: string, extra = {}) => ({ id, title: 'Задача 😀 ["{}"]', status, ...extra });
  const working = thread("working", "running", { privateMetadata: "must-not-cross-ssh" });
  const active = [
    working,
    thread("approval", "idle", { pendingRuntimeRequest: {} }),
    thread("background", "completed", { pendingBackgroundTasks: [{}] }),
    thread("done", "completed", { latestRunCompletedAt: iso() }),
    thread("failed", "failed", { latestRunCompletedAt: iso() }),
    thread("unread", "completed", { latestRunCompletedAt: iso(-600_000), lastVisitedAt: iso(-700_000) }),
    thread("failed-unread", "failed", { latestRunCompletedAt: iso(-600_000), lastVisitedAt: iso(-700_000) }),
    thread("subagent", "waiting", {
      creationSource: "mcp",
      delegatedFrom: { environmentId: "origin-environment", threadId: "origin", title: "must-not-cross-ssh" },
      lineage: { parentThreadId: "working", relationshipToParent: "subagent", rootThreadId: "must-not-cross-ssh" },
      pendingRuntimeRequest: { id: "must-not-cross-ssh", kind: "user_input", userOnly: true },
    }),
    thread("workflow-step", "running", {
      creationSource: "server",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: "must-not-cross-ssh",
        workflowStep: true,
      },
      workflowRun: { runId: "must-not-cross-ssh" },
    }),
  ];
  const ignored = [
    thread("archived", "running", { archivedAt: iso() }),
    thread("settled", "running", { settledOverride: "settled" }),
    thread("snoozed", "running", { snoozedUntil: iso(60_000) }),
    thread("viewed", "completed", { latestRunCompletedAt: iso(), lastVisitedAt: iso() }),
    thread("old-completed-missing", "completed", { latestRunCompletedAt: iso(-600_000) }),
    thread("old-failed-missing", "failed", { latestRunCompletedAt: iso(-600_000) }),
    thread("old-completed-invalid", "completed", {
      latestRunCompletedAt: iso(-600_000),
      lastVisitedAt: "not-a-date",
    }),
    thread("old-failed-invalid", "failed", {
      latestRunCompletedAt: iso(-600_000),
      lastVisitedAt: "not-a-date",
    }),
    thread("old-completed-zero", "completed", {
      latestRunCompletedAt: iso(-600_000),
      lastVisitedAt: "1970-01-01T00:00:00.000Z",
    }),
    thread("old-failed-zero", "failed", {
      latestRunCompletedAt: iso(-600_000),
      lastVisitedAt: "1970-01-01T00:00:00.000Z",
    }),
    thread("old-completed-later", "completed", {
      latestRunCompletedAt: iso(-600_000),
      lastVisitedAt: iso(-500_000),
    }),
    thread("old-failed-later", "failed", {
      latestRunCompletedAt: iso(-600_000),
      lastVisitedAt: iso(-500_000),
    }),
    ...[
      { lineage: { parentThreadId: "working", relationshipToParent: "subagent" } },
      { lineage: { parentThreadId: "working", relationshipToParent: "fork", sideChat: true } },
      { lineage: { parentThreadId: null, relationshipToParent: null, workflowStep: true } },
      { delegatedFrom: { environmentId: "origin-environment", threadId: "origin" } },
    ].map((origin) =>
      thread("unread-by-agent", "completed", {
        latestRunCompletedAt: iso(-600_000),
        lastVisitedAt: iso(-700_000),
        ...origin,
      }),
    ),
  ];
  const history = Array.from({ length: 12_000 }, () =>
    thread("old", "completed", { latestRunCompletedAt: iso(-600_000), lineage: "x".repeat(800) }),
  );
  let payload = JSON.stringify({ schemaVersion: 2, threads: [...history, ...ignored, ...active] });
  assert.ok(Buffer.byteLength(payload) > 8 * 1024 * 1024);
  let status = 200;
  // Queued bodies let independent snapshots be read concurrently instead of one SSH round trip at a time.
  const queued: string[] = [];
  const server = createServer((request, response) => {
    // T3 skips building the settled threads and idle subagents that keys never show.
    assert.equal(request.url, "/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1");
    assert.equal(request.headers.authorization, "Bearer fixture-token");
    assert.equal(request.headers["x-t3-orchestration-protocol"], "2");
    response.writeHead(status, { "content-type": "application/json" });
    response.end(queued.shift() ?? payload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const runtimeRoot = join(root, ".t3", "userdata");
  await mkdir(runtimeRoot, { recursive: true });
  await writeFile(
    join(runtimeRoot, "server-runtime.json"),
    JSON.stringify({ version: 1, pid: process.pid, origin: `http://127.0.0.1:${address.port}` }),
  );
  await writeFile(join(runtimeRoot, "environment-id"), "fixture-environment");
  const spawn = childProcess.spawn;
  context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
    assert.equal(command, "/usr/bin/ssh");
    assert.equal(args.includes("fixture-token"), false);
    // Execute the actual remote program against an isolated runtime and HTTP fixture.
    return spawn("/bin/sh", ["-c", args.at(-1)!], {
      ...options,
      env: { ...process.env, HOME: root },
      stdio: ["pipe", "pipe", "ignore"],
    });
  });
  syncBuiltinESMExports();
  const collect = () =>
    t3SshRequest(
      "fixture-host",
      { environmentId: "fixture-environment", token: "fixture-token" },
      new AbortController().signal,
    );
  try {
    const result = (await collect()) as { schemaVersion: number; threads: Array<Record<string, unknown>> };
    assert.equal(result.schemaVersion, 2);
    assert.deepEqual(
      result.threads.map((item) => item.id),
      ["working", "approval", "background", "done", "failed", "unread", "failed-unread", "subagent", "workflow-step"],
    );
    assert.equal(result.threads[0]?.title, 'Задача 😀 ["{}"]');
    assert.equal(result.threads[1]?.pendingRuntimeRequest, true);
    assert.deepEqual(result.threads[2]?.pendingBackgroundTasks, [true]);
    assert.deepEqual(result.threads[7], {
      id: "subagent",
      title: 'Задача 😀 ["{}"]',
      status: "waiting",
      creationSource: "mcp",
      delegatedFrom: { environmentId: "origin-environment", threadId: "origin" },
      lineage: { parentThreadId: "working", relationshipToParent: "subagent" },
      pendingRuntimeRequest: { kind: "user_input", userOnly: true },
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
    });
    assert.deepEqual(result.threads[8], {
      id: "workflow-step",
      title: 'Задача 😀 ["{}"]',
      status: "running",
      creationSource: "server",
      lineage: { parentThreadId: null, relationshipToParent: null, workflowStep: true },
      pendingRuntimeRequest: false,
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
    });
    assert.equal(JSON.stringify(result).includes("must-not-cross-ssh"), false);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4096);
    const invalidSnapshots = [
      '{"schemaVersion":2}',
      '{"schemaVersion":[2],"threads":[]}',
      '{"schemaVersion":2,"threads":[],"threads":[]}',
      `{"schemaVersion":2,"threads":[${JSON.stringify(working)},]}`,
      `{"schemaVersion":2,"threads":[${JSON.stringify(working)}`,
      '{"schemaVersion":2,"threads":[]}false',
      `{"schemaVersion":2,"threads":[],"projects":[${"[".repeat(65)}0${"]".repeat(65)}]}`,
      JSON.stringify({ schemaVersion: 2, threads: [thread("huge", "idle", { lineage: "x".repeat(262_144) })] }),
      JSON.stringify({ schemaVersion: 2, threads: Array.from({ length: 10_001 }, () => working) }),
      JSON.stringify({
        schemaVersion: 2,
        threads: Array.from({ length: 9000 }, () => thread("large", "running", { title: "x".repeat(1200) })),
      }),
    ];
    queued.push(...invalidSnapshots);
    await Promise.all(invalidSnapshots.map(() => assert.rejects(collect(), /T3 SSH unavailable/u)));
    payload = JSON.stringify({ schemaVersion: 2, threads: active });
    status = 401;
    await assert.rejects(collect(), /T3 SSH credential rejected/u);
    status = 500;
    await assert.rejects(collect(), /T3 SSH unavailable/u);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

function boundaryRecord(units: number): string {
  const prefix = '"\\u0001';
  const remaining = units - prefix.length - 1;
  const emoji = "😀".repeat(Math.floor(remaining / 2));
  const ascii = "a".repeat(remaining % 2);
  return `${prefix}${emoji}${ascii}"`;
}

test("remote Python reader matches the local UTF-16 unit record ceiling with split emoji input", {
  skip: process.platform === "win32",
}, async () => {
  const active = { id: "active", title: "ok\u0001", status: "running" };
  const snapshot = (units: number) =>
    `{"schemaVersion":2,"threads":[${JSON.stringify(active)}],"projects":[${boundaryRecord(units)}]}`;
  const program = `import base64, json, sys, urllib.request
config = json.load(sys.stdin)
exec(config["reader"])
origin = "http://127.0.0.1:12345"
raw = base64.b64decode(config["payload"])
class Response:
 def __init__(self):
  self.first, self.offset = True, config["split"]
 def __enter__(self): return self
 def __exit__(self, *args): pass
 def read1(self, size):
  if self.first:
   self.first = False
   return raw[:self.offset]
  if self.offset >= len(raw): return b""
  end = min(len(raw), self.offset + 65536)
  chunk = raw[self.offset:end]
  self.offset = end
  return chunk
class Opener:
 def __init__(self): self.response = Response()
 def open(self, *args, **kwargs): return self.response
opener = Opener()
try:
 print(json.dumps({"result": read_shell("fixture-token", 0)}))
except Exception as error:
 print(json.dumps({"error": str(error)}))
`;
  const run = (units: number) => {
    const raw = Buffer.from(snapshot(units));
    const emoji = Buffer.from("😀");
    const split = raw.indexOf(emoji) + 1;
    assert.ok(split > 1 && split < raw.length);
    const result = childProcess.spawnSync("python3", ["-c", program], {
      input: JSON.stringify({ reader: REMOTE_SHELL_READER, payload: raw.toString("base64"), split }),
      encoding: "utf8",
      signal: AbortSignal.timeout(12_000),
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as { result?: { schemaVersion: number; threads: unknown[] }; error?: string };
  };
  const passed = run(262_144);
  assert.equal(passed.error, undefined);
  assert.deepEqual(passed.result?.threads, [
    {
      ...active,
      pendingRuntimeRequest: false,
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
    },
  ]);
  assert.deepEqual(run(262_145), { error: "record size" });
});

test("remote Python deadline stops a continuously readable shell and closes the response", {
  skip: process.platform === "win32",
}, async () => {
  const program = `import json, sys, signal, time, urllib.request
exec(json.load(sys.stdin)["reader"])
origin = "http://127.0.0.1:12345"
closed = False
requested = []
class Response:
 def __enter__(self): return self
 def __exit__(self, *args):
  global closed
  closed = True
 def read1(self, size):
  time.sleep(0.05)
  return b" " * 4096
class Opener:
 def open(self, *args, **kwargs): return Response()
opener = Opener()
def test_deadline(*args): raise RuntimeError("reader exceeded its own deadline")
signal.signal(signal.SIGALRM, test_deadline)
signal.setitimer(signal.ITIMER_REAL, 10)
# Record the deadline the reader asks for and deliver that same alarm sooner, so the
# timeout and response close run through a real SIGALRM without a 7 s wait.
real_setitimer = signal.setitimer
def setitimer(which, seconds):
 if seconds <= 0: return real_setitimer(which, seconds)
 requested.append(seconds)
 return real_setitimer(which, 0.25)
signal.setitimer = setitimer
try: read_shell("fixture-token", 0)
except TimeoutError: print(json.dumps({"deadline": True, "closed": closed, "requested": requested}))
`;
  const result = await new Promise<string>((resolve, reject) => {
    const child = childProcess.spawn("python3", ["-c", program], {
      stdio: ["pipe", "pipe", "pipe"],
      signal: AbortSignal.timeout(12_000),
    });
    let output = "";
    let error = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      error += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(output) : reject(new Error(error))));
    child.stdin.end(JSON.stringify({ reader: REMOTE_SHELL_READER }));
  });
  assert.deepEqual(JSON.parse(result), { deadline: true, closed: true, requested: [7] });
});

test("remote Python reader bounds chunked usage ticket replies at 16 KiB and keeps credential classification", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-usage-ticket-"));
  let ticketSize = 0;
  let ticketStatus = 200;
  let ticketRequests = 0;
  let upgrades = 0;
  let wsTickets = 0;
  const server = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/api/auth/websocket-ticket") {
      ticketRequests++;
      assert.equal(request.headers.authorization, "Bearer fixture-token");
      if (ticketStatus !== 200) {
        response.writeHead(ticketStatus, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      const base = Buffer.from(JSON.stringify({ ticket: "fixture-ticket" }));
      const body = Buffer.concat([base, Buffer.alloc(ticketSize - base.length, 0x20)]);
      response.writeHead(200, { "content-type": "application/json" });
      response.write(body.subarray(0, 1024));
      setImmediate(() => response.end(body.subarray(1024)));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  server.on("upgrade", () => {
    upgrades++;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket, request) => {
    wsTickets++;
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    assert.equal(url.searchParams.get("wsTicket"), "fixture-ticket");
    socket.on("message", (raw) => {
      let frame: { _tag?: string; tag?: string } | undefined;
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (frame?._tag === "Pong") return;
      if (frame?.tag !== "server.getConfig") return;
      socket.send(
        JSON.stringify({
          _tag: "Exit",
          requestId: "1",
          exit: {
            _tag: "Success",
            value: {
              providers: [
                {
                  driver: "codex",
                  usageLimits: {
                    windows: [{ id: "primary", kind: "session", usedPercent: 13, windowDurationMins: 300 }],
                  },
                },
              ],
            },
          },
        }),
      );
    });
  });
  const runtimeRoot = join(root, ".t3", "userdata");
  await mkdir(runtimeRoot, { recursive: true });
  await writeFile(
    join(runtimeRoot, "server-runtime.json"),
    JSON.stringify({ version: 1, pid: process.pid, origin: `http://127.0.0.1:${address.port}` }),
  );
  await writeFile(join(runtimeRoot, "environment-id"), "fixture-environment");
  const spawn = childProcess.spawn;
  context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
    assert.equal(command, "/usr/bin/ssh");
    assert.equal(args.includes("fixture-token"), false);
    return spawn("/bin/sh", ["-c", args.at(-1)!], {
      ...options,
      env: { ...process.env, HOME: root },
      stdio: ["pipe", "pipe", "ignore"],
    });
  });
  syncBuiltinESMExports();
  const collect = () =>
    t3SshRequest(
      "fixture-host",
      { environmentId: "fixture-environment", token: "fixture-token", usage: true },
      new AbortController().signal,
    );
  try {
    ticketSize = 16_384;
    const compact = (await collect()) as { providers: Array<{ driver: string }> };
    assert.equal(compact.providers[0]?.driver, "codex");
    assert.equal(ticketRequests, 1);
    assert.equal(upgrades, 1, "an in-budget reply reaches the socket upgrade");
    assert.equal(wsTickets, 1);

    ticketSize = 16_385;
    await assert.rejects(collect(), /T3 SSH unavailable/u);
    assert.equal(ticketRequests, 2);
    assert.equal(upgrades, 1, "an over-budget reply never reaches the socket upgrade");
    assert.equal(wsTickets, 1);

    ticketStatus = 401;
    await assert.rejects(collect(), /T3 SSH credential rejected/u);
    assert.equal(upgrades, 1);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("remote Python usage deadline stops a streaming ticket reply and closes it", {
  skip: process.platform === "win32",
}, async () => {
  const program = `import json, sys, signal, time, urllib.request
exec(json.load(sys.stdin)["reader"])
origin = "http://127.0.0.1:12345"
closed = False
requested = []
class Response:
 def __enter__(self): return self
 def __exit__(self, *args):
  global closed
  closed = True
 def read(self, size):
  while True: time.sleep(0.05)
class Opener:
 def open(self, *args, **kwargs): return Response()
opener = Opener()
def test_deadline(*args): raise RuntimeError("reader exceeded its own deadline")
signal.signal(signal.SIGALRM, test_deadline)
signal.setitimer(signal.ITIMER_REAL, 10)
# Record the deadline the reader asks for and deliver that same alarm sooner, so the
# timeout and response close run through a real SIGALRM without a 7 s wait.
real_setitimer = signal.setitimer
def setitimer(which, seconds):
 if seconds <= 0: return real_setitimer(which, seconds)
 requested.append(seconds)
 return real_setitimer(which, 0.25)
signal.setitimer = setitimer
try: read_usage("fixture-token")
except TimeoutError: print(json.dumps({"deadline": True, "closed": closed, "requested": requested}))
`;
  const result = await new Promise<string>((resolve, reject) => {
    const child = childProcess.spawn("python3", ["-c", program], {
      stdio: ["pipe", "pipe", "pipe"],
      signal: AbortSignal.timeout(12_000),
    });
    let output = "";
    let error = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      error += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(output) : reject(new Error(error))));
    child.stdin.end(JSON.stringify({ reader: REMOTE_USAGE_READER }));
  });
  assert.deepEqual(JSON.parse(result), { deadline: true, closed: true, requested: [7] });
});

test("T3 SSH setup preserves unrelated configuration and rejects non-object roots", {
  skip: process.platform !== "darwin",
}, async (context) => {
  const fixtureDir = await mkdtemp(join(tmpdir(), "deck-t3-ssh-setup-fixture-"));
  context.after(() => rm(fixtureDir, { recursive: true, force: true }));
  const projectRoot = fileURLToPath(new URL("..", import.meta.url));
  const script = join(projectRoot, "scripts", "connect-t3-ssh.ts");
  const stub = join(fixtureDir, "stub-ssh.mjs");
  await writeFile(
    stub,
    [
      'import childProcess from "node:child_process";',
      'import { EventEmitter } from "node:events";',
      'import { appendFileSync, renameSync } from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      "childProcess.spawn = (command) => {",
      '  if (command !== "/usr/bin/ssh") throw new Error("Unexpected command");',
      "  const child = new EventEmitter();",
      "  child.kill = () => {};",
      "  child.stdout = new EventEmitter();",
      "  child.stdin = new EventEmitter();",
      '  child.stdin.end = (chunk = "") => {',
      "    const request = JSON.parse(chunk);",
      '    appendFileSync(process.env.STUB_SSH_LOG, JSON.stringify(request) + "\\n");',
      "    if (process.env.STUB_MIGRATE) renameSync(...JSON.parse(process.env.STUB_MIGRATE));",
      "    const response = request.pair",
      '      ? { environmentId: "paired-environment", token: "paired-fixture-token" }',
      "      : { schemaVersion: 2, threads: [] };",
      "    queueMicrotask(() => {",
      '      child.stdout.emit("data", Buffer.from(JSON.stringify(response)));',
      '      child.emit("close", 0);',
      "    });",
      "  };",
      "  return child;",
      "};",
      "syncBuiltinESMExports();",
    ].join("\n"),
  );
  const createCaseEnv = async (name: string) => {
    const home = await mkdtemp(join(tmpdir(), `deck-t3-ssh-setup-${name}-`));
    context.after(() => rm(home, { recursive: true, force: true }));
    const root = join(home, "Library", "Application Support", "AgentDeck");
    await mkdir(root, { recursive: true });
    const configPath = join(root, "t3code.json");
    const sshLog = join(home, "ssh.jsonl");
    const run = (args: string[], env: Record<string, string> = {}) =>
      new Promise<{ code: number | null; output: string }>((resolve, reject) => {
        const child = childProcess.spawn(
          process.execPath,
          ["--import", import.meta.resolve("tsx"), "--import", pathToFileURL(stub).href, script, ...args],
          {
            cwd: projectRoot,
            env: { ...process.env, HOME: home, STUB_SSH_LOG: sshLog, ...env },
            stdio: "pipe",
          },
        );
        let output = "";
        child.stdout.on("data", (chunk) => {
          output += chunk;
        });
        child.stderr.on("data", (chunk) => {
          output += chunk;
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, output }));
      });
    return { home, root, configPath, sshLog, run };
  };
  const remote = { host: "fixture-host", environmentId: "fixture-environment", token: "remote-fixture" };
  const damaged = { host: "damaged-host", environmentId: "damaged-environment", token: "private damaged token" };
  const preserved = {
    origin: "http://127.0.0.1:12345",
    token: "local-fixture-token",
    future: { nested: { enabled: true } },
    sibling: "keep",
  };
  const [saved, migratedContent, repairedContent] = await Promise.all([
    (async () => {
      const { configPath, sshLog, run } = await createCaseEnv("add");
      await writeFile(configPath, JSON.stringify({ ...preserved, sshConnections: [remote] }), { mode: 0o600 });
      const result = await run(["new-host"]);
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /T3 Code SSH read-only connection ready/u);
      assert.doesNotMatch(result.output, /paired-fixture-token|local-fixture-token|remote-fixture/u);
      const content = await readFile(configPath, "utf8");
      assert.deepEqual(JSON.parse(content), {
        ...preserved,
        sshConnections: [
          remote,
          { host: "new-host", environmentId: "paired-environment", token: "paired-fixture-token" },
        ],
      });
      assert.equal((await stat(configPath)).mode & 0o777, 0o600);
      assert.ok((await readFile(sshLog, "utf8")).trim().length > 0);
      return content;
    })(),
    (async () => {
      // The launcher moves the pre-rename state root while SSH pairing is still running.
      const { home, root, configPath, run } = await createCaseEnv("migrate");
      const legacyRoot = join(home, "Library", "Application Support", "CodexDeck");
      await rename(root, legacyRoot);
      await writeFile(join(legacyRoot, "t3code.json"), JSON.stringify({ ...preserved, sshConnections: [remote] }), {
        mode: 0o600,
      });
      const migrated = await run(["new-host"], { STUB_MIGRATE: JSON.stringify([legacyRoot, root]) });
      assert.equal(migrated.code, 0, migrated.output);
      const content = await readFile(configPath, "utf8");
      assert.equal((await stat(configPath)).mode & 0o777, 0o600);
      await assert.rejects(stat(legacyRoot), { code: "ENOENT" });
      const lockPath = join(root, "t3code-connect.lock");
      const lockInfo = await stat(lockPath);
      assert.equal(lockInfo.isFile(), true);
      assert.equal(lockInfo.mode & 0o777, 0o600);
      assert.equal(await readFile(lockPath, "utf8"), "", "the lock helper clears the permanent lock file");
      const unlockProbe = await new Promise<number | null>((resolve, reject) => {
        const child = childProcess.spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { withT3ConfigLock } from ${JSON.stringify(new URL("../scripts/t3-config-lock.mjs", import.meta.url).href)};
await withT3ConfigLock(async () => {}, { timeoutMs: 2_000 });`,
          ],
          { env: { ...process.env, HOME: home }, stdio: "ignore" },
        );
        child.on("error", reject);
        child.on("close", resolve);
      });
      assert.equal(unlockProbe, 0, "the migrated lock file is unlocked after setup");
      return content;
    })(),
    (async () => {
      const { configPath, run } = await createCaseEnv("repair");
      await writeFile(configPath, JSON.stringify({ ...preserved, sshConnections: [damaged, remote] }), { mode: 0o600 });
      const repaired = await run(["new-host"]);
      assert.equal(repaired.code, 0, repaired.output);
      assert.match(repaired.output, /Removed 1 invalid saved SSH connection/u);
      assert.doesNotMatch(repaired.output, /damaged|remote-fixture|paired-fixture-token/u);
      return readFile(configPath, "utf8");
    })(),
    (async () => {
      const { configPath, sshLog, run } = await createCaseEnv("reuse");
      await writeFile(configPath, JSON.stringify({ ...preserved, sshConnections: [remote] }), { mode: 0o600 });
      await writeFile(sshLog, "");
      const reused = await run(["fixture-host"]);
      assert.equal(reused.code, 0, reused.output);
      const afterReuse = JSON.parse(await readFile(configPath, "utf8")) as {
        sshConnections: Array<{ host: string; token: string }>;
      };
      assert.equal(
        afterReuse.sshConnections.find((item) => item.host === "fixture-host")?.token,
        "remote-fixture",
        "saved SSH session is reused unless --replace is passed",
      );
      const reuseRequests = (await readFile(sshLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { pair?: boolean });
      assert.equal(
        reuseRequests.some((entry) => entry.pair === true),
        false,
      );
    })(),
    (async () => {
      // Replacing a host when two entries share that alias replaces only the first and preserves the second environment.
      const { configPath, run } = await createCaseEnv("replace");
      const secondOnSameHost = {
        host: "fixture-host",
        environmentId: "second-environment",
        token: "second-remote-fixture",
      };
      await writeFile(configPath, JSON.stringify({ ...preserved, sshConnections: [remote, secondOnSameHost] }), {
        mode: 0o600,
      });
      const replacedOne = await run(["--replace", "fixture-host"]);
      assert.equal(replacedOne.code, 0, replacedOne.output);
      assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
        ...preserved,
        sshConnections: [
          { host: "fixture-host", environmentId: "paired-environment", token: "paired-fixture-token" },
          secondOnSameHost,
        ],
      });
    })(),
    ...[{ marker: "not-an-array" }, Array.from({ length: 9 }, () => damaged)].map(async (sshConnections, index) => {
      const { configPath, run } = await createCaseEnv(`invalid-conns-${index}`);
      const original = JSON.stringify({ ...preserved, sshConnections });
      await writeFile(configPath, original, { mode: 0o600 });
      assert.equal((await run(["new-host"])).code, 1);
      assert.equal(await readFile(configPath, "utf8"), original);
    }),
    ...["null", '[{"marker":"private-root-fixture"}]', '"private-root-fixture"'].map(async (original, index) => {
      const { configPath, run } = await createCaseEnv(`invalid-root-${index}`);
      await writeFile(configPath, original, { mode: 0o600 });
      const invalid = await run(["new-host"]);
      assert.equal(invalid.code, 1, `${original}: ${invalid.output}`);
      assert.doesNotMatch(invalid.output, /private-root-fixture/u);
      assert.equal(await readFile(configPath, "utf8"), original);
      assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    }),
  ]);
  assert.equal(migratedContent, saved, "the pairing lands in the moved state root");
  assert.equal(repairedContent, saved, "valid entries survive next to the new host");
});

test("remote Python runtime validation rejects unsafe files and invalid PIDs before probing or HTTP", {
  skip: process.platform === "win32",
  timeout: 20_000,
}, async (context) => {
  const siteDir = await mkdtemp(join(tmpdir(), "deck-t3-python-runtime-"));
  context.after(() => rm(siteDir, { recursive: true, force: true }));
  await writeFile(
    join(siteDir, "sitecustomize.py"),
    `import json, os
marker = os.environ.get("T3_PY_PROBE_MARKER")
if marker:
    real_kill = os.kill
    def record_kill(pid, signal):
        with open(marker, "a") as file:
            file.write(json.dumps([pid, signal]) + "\\n")
        return real_kill(pid, signal)
    os.kill = record_kill
if os.environ.get("T3_PY_FAKE_UID"):
    os.getuid = lambda: int(os.environ["T3_PY_FAKE_UID"])
`,
  );
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const caseEnvs = new Map<string, { home: string; markerPath: string; fakeUid?: number }>();
  const spawn = childProcess.spawn;
  context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
    assert.equal(command, "/usr/bin/ssh");
    const host = args.at(-2)!;
    const caseEnv = caseEnvs.get(host);
    assert.ok(caseEnv, `missing isolated environment for ${host}`);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: caseEnv.home,
      PYTHONPATH: siteDir,
      PYTHONDONTWRITEBYTECODE: "1",
      T3_PY_PROBE_MARKER: caseEnv.markerPath,
    };
    if (caseEnv.fakeUid !== undefined) env.T3_PY_FAKE_UID = String(caseEnv.fakeUid);
    return spawn("/bin/sh", ["-c", args.at(-1)!], {
      ...options,
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
  });
  syncBuiltinESMExports();
  let caseIndex = 0;
  const createCase = async (fakeUid?: number) => {
    const host = `case-${caseIndex++}`;
    const home = await mkdtemp(join(tmpdir(), `deck-t3-python-${host}-`));
    context.after(() => rm(home, { recursive: true, force: true }));
    const runtimeRoot = join(home, ".t3", "userdata");
    await mkdir(runtimeRoot, { recursive: true });
    const runtimePath = join(runtimeRoot, "server-runtime.json");
    const environmentIdPath = join(runtimeRoot, "environment-id");
    const markerPath = join(home, "probe.log");
    await writeFile(environmentIdPath, "fixture-environment");
    caseEnvs.set(host, { home, markerPath, fakeUid });
    const probes = async () => {
      const raw = await readFile(markerPath, "utf8").catch(() => "");
      return raw
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as [unknown, unknown]);
    };
    const collect = () =>
      t3SshRequest(
        host,
        { environmentId: "fixture-environment", token: "fixture-token" },
        new AbortController().signal,
      );
    return { home, runtimeRoot, runtimePath, environmentIdPath, probes, collect };
  };
  const realUid = process.getuid!();
  try {
    const rejectBeforeProbe = async (
      setup: (item: Awaited<ReturnType<typeof createCase>>) => Promise<void>,
      fakeUid?: number,
    ) => {
      const item = await createCase(fakeUid);
      await setup(item);
      await assert.rejects(item.collect(), /T3 SSH unavailable/u);
      assert.deepEqual(await item.probes(), []);
    };
    const rejectUnsafeEnvironmentId = async (
      setup: (item: Awaited<ReturnType<typeof createCase>>) => Promise<void>,
    ) => {
      const item = await createCase();
      await writeFile(item.runtimePath, JSON.stringify({ version: 1, origin, pid: process.pid }));
      await setup(item);
      await assert.rejects(item.collect(), /T3 SSH unavailable/u);
    };

    const badRuntimes: unknown[] = [
      ...[0, -1, true, "123", 1.5, 2_147_483_648].map((pid) => ({ version: 1, origin, pid })),
      { version: true, origin, pid: process.pid },
      { version: 1, origin: 123, pid: process.pid },
      { version: 1, origin: "http://127.0.0.1:0", pid: process.pid },
      { version: 1, origin: "http://127.0.0.1:", pid: process.pid },
      { version: 1, origin: `HTTP://127.0.0.1:${address.port}`, pid: process.pid },
      { version: 1, origin: "http://127.0.0.1:080", pid: process.pid },
      { version: 1, origin: "http://127.0.0.1:65536", pid: process.pid },
      { version: 1, origin: "http://[::1]:0", pid: process.pid },
      { version: 1, origin: "http://[::1]:", pid: process.pid },
      { version: 1, origin: `http://@127.0.0.1:${address.port}`, pid: process.pid },
    ];

    await Promise.all([
      rejectBeforeProbe(async ({ home, runtimePath }) => {
        const symlinkTarget = join(home, "target-runtime.json");
        await writeFile(symlinkTarget, JSON.stringify({ version: 1, origin, pid: process.pid }));
        await symlink(symlinkTarget, runtimePath);
      }),
      rejectBeforeProbe(async ({ runtimePath }) => {
        await writeFile(runtimePath, JSON.stringify({ version: 1, origin, pid: process.pid, pad: "x".repeat(20_000) }));
      }),
      rejectBeforeProbe(async ({ runtimePath }) => {
        await mkdir(runtimePath);
      }),
      rejectBeforeProbe(async ({ runtimePath }) => {
        childProcess.execFileSync("/usr/bin/mkfifo", [runtimePath]);
      }),
      rejectBeforeProbe(
        async ({ runtimePath }) => {
          await writeFile(runtimePath, JSON.stringify({ version: 1, origin, pid: process.pid }));
        },
        realUid === 0 ? 1 : realUid + 1,
      ),
      ...badRuntimes.map((value) =>
        rejectBeforeProbe(async ({ runtimePath }) => {
          await writeFile(runtimePath, JSON.stringify(value));
        }),
      ),
      rejectUnsafeEnvironmentId(async ({ home, environmentIdPath }) => {
        const environmentTarget = join(home, "environment-id-target");
        await writeFile(environmentTarget, "fixture-environment");
        await rm(environmentIdPath, { force: true });
        await symlink(environmentTarget, environmentIdPath);
      }),
      rejectUnsafeEnvironmentId(async ({ environmentIdPath }) => {
        await writeFile(environmentIdPath, "x".repeat(2048));
      }),
      rejectUnsafeEnvironmentId(async ({ environmentIdPath }) => {
        await rm(environmentIdPath, { recursive: true, force: true });
        await mkdir(environmentIdPath);
      }),
      rejectUnsafeEnvironmentId(async ({ environmentIdPath }) => {
        await rm(environmentIdPath, { force: true });
        childProcess.execFileSync("/usr/bin/mkfifo", [environmentIdPath]);
      }),
    ]);
    assert.equal(requests, 0, "unsafe runtimes and environment identities must fail before HTTP");

    const valid = await createCase();
    await writeFile(valid.runtimePath, JSON.stringify({ version: 1, origin, pid: process.pid }));
    const result = (await valid.collect()) as { schemaVersion: number; threads: unknown[] };
    assert.equal(result.schemaVersion, 2);
    assert.deepEqual(result.threads, []);
    assert.deepEqual(await valid.probes(), [[process.pid, 0]]);
    assert.equal(requests, 1);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("SSH request reports the embedded remote deadline as TimeoutError", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-ssh-deadline-"));
  const runtimeRoot = join(root, ".t3", "userdata");
  const siteDir = join(root, "python");
  await mkdir(runtimeRoot, { recursive: true });
  await mkdir(siteDir, { recursive: true });
  await writeFile(
    join(siteDir, "sitecustomize.py"),
    [
      "import signal",
      "_original = signal.setitimer",
      "def _setitimer(which, seconds, interval=0.0):",
      " if which == signal.ITIMER_REAL and seconds > 0.25: seconds = 0.25",
      " return _original(which, seconds, interval)",
      "signal.setitimer = _setitimer",
      "",
    ].join("\n"),
  );
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write(" ");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await writeFile(
    join(runtimeRoot, "server-runtime.json"),
    JSON.stringify({ version: 1, pid: process.pid, origin: `http://127.0.0.1:${address.port}` }),
  );
  await writeFile(join(runtimeRoot, "environment-id"), "fixture-environment");
  const spawn = childProcess.spawn;
  let spawned = 0;
  context.mock.method(childProcess, "spawn", (command: string, args: string[], options: { signal: AbortSignal }) => {
    assert.equal(command, "/usr/bin/ssh");
    assert.equal(args.includes("fixture-token"), false);
    spawned++;
    // Run the actual remote program against an isolated runtime and HTTP fixture.
    return spawn("/bin/sh", ["-c", args.at(-1)!], {
      ...options,
      env: { ...process.env, HOME: root, PYTHONPATH: siteDir },
      stdio: ["pipe", "pipe", "ignore"],
    });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      t3SshRequest(
        "fixture-host",
        { environmentId: "fixture-environment", token: "fixture-token" },
        new AbortController().signal,
      ),
      (error: unknown) => error instanceof Error && error.name === "TimeoutError",
    );
    assert.equal(spawned, 1);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("SSH requests accept the size ceiling and stop once when output exceeds it", async (context) => {
  const limit = 8 * 1024 * 1024;
  const emptyPayload = JSON.stringify({ data: "" });
  const dataLength = limit - Buffer.byteLength(emptyPayload);
  const boundaryPayload = JSON.stringify({ data: "x".repeat(dataLength) });
  assert.equal(Buffer.byteLength(boundaryPayload), limit);

  class FakeInputStream extends EventEmitter {
    end(_data?: string) {}
  }
  class FakeOutputStream extends EventEmitter {
    destroyed = false;
    destroy() {
      this.destroyed = true;
      this.removeAllListeners("data");
      this.emit("close");
    }
  }
  class FakeChild extends EventEmitter {
    readonly stdin = new FakeInputStream();
    readonly stdout = new FakeOutputStream();
    kills = 0;
    kill() {
      this.kills += 1;
      return true;
    }
  }

  const children: FakeChild[] = [];
  context.mock.method(childProcess, "spawn", () => {
    const child = new FakeChild();
    children.push(child);
    return child as unknown as ReturnType<typeof childProcess.spawn>;
  });
  syncBuiltinESMExports();
  try {
    const request = () =>
      t3SshRequest(
        "fixture-host",
        { environmentId: "fixture-environment", token: "fixture-token" },
        new AbortController().signal,
      );

    const boundary = request();
    const boundaryChild = children[0]!;
    boundaryChild.stdout.emit("data", Buffer.from(boundaryPayload));
    boundaryChild.emit("close", 0);
    const parsed = (await boundary) as { data: string };
    assert.equal(parsed.data.length, dataLength);
    assert.equal(boundaryChild.kills, 0);

    const oversized = request();
    const oversizedChild = children[1]!;
    oversizedChild.stdout.emit("data", Buffer.alloc(limit + 1));
    await assert.rejects(oversized, /T3 SSH response too large/u);
    oversizedChild.stdout.emit("data", Buffer.from("additional"));
    oversizedChild.emit("close", 0);
    assert.equal(oversizedChild.kills, 1);
    assert.equal(oversizedChild.stdout.destroyed, true);
    assert.equal(oversizedChild.stdout.listenerCount("data"), 0);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
