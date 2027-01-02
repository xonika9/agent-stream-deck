import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { type WebSocket, WebSocketServer } from "ws";
// @ts-expect-error Build options are shared with plain ESM release scripts.
import { buildOptions } from "../scripts/build-options.mjs";
import test from "node:test";
import { constants, createContext, runInContext, runInNewContext, type Context } from "node:vm";
import { buildActiveCatalogDiscoveryExpression, buildSnapshotPayloadExpression } from "#codex";
import {
  buildEnsureThreadActivatedExpression,
  CodexMicroRendererBridge,
  CodexNotRunningError,
  hasMacCodexExecutable,
  localBridgeFailureReason,
  macCodexExecutablePathFromWatcherState,
  nativeActionKey,
  readPinnedSidebarSlots,
  resolveAgentDispatch,
  retainEvaluationPromise,
  selectCodexMainTarget,
} from "#codex";
import { OFFICIAL_KEYCAP_IDS } from "#codex";
import { visualStatusFromMicro } from "#agents";
import type { MicroSnapshot } from "#agents";
import { SNAPSHOT_EXPRESSION } from "../src/codex/renderer-expressions.js";
import { agentDeckStateRoot } from "../src/runtime/paths.js";

test("official Micro statuses map to the Stream Deck color states and unknown states stay idle", () => {
  for (const [micro, visual] of [
    ["off", "empty"],
    ["working", "thinking"],
    ["thinking", "thinking"],
    ["unread", "complete"],
    ["done", "complete"],
    ["completed", "complete"],
    ["approval", "input"],
    ["attention", "input"],
    ["awaiting-approval", "input"],
    ["awaiting-response", "input"],
    ["error", "error"],
    ["idle", "idle"],
    ["future-state", "idle"],
  ] as const) {
    assert.equal(visualStatusFromMicro(micro), visual, micro);
  }
});

test("only an explicit stopped-Codex marker suppresses local bridge diagnostics", () => {
  assert.equal(localBridgeFailureReason(new CodexNotRunningError()), "codex-not-running");
  assert.equal(localBridgeFailureReason(new Error("temporary bridge failure")), "local-bridge-unavailable");
});

test("macOS watcher state excludes CodexBar false positives before bridge discovery", () => {
  const codexExecutable = "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT";
  assert.equal(
    macCodexExecutablePathFromWatcherState(`{"lastGeneration":"123:Sat Aug 22 16:03:23 2026:${codexExecutable}"}`),
    codexExecutable,
  );
  assert.equal(macCodexExecutablePathFromWatcherState('{"lastGeneration":null}'), null);
  assert.equal(macCodexExecutablePathFromWatcherState('{"lastGeneration":123}'), undefined);
  assert.equal(hasMacCodexExecutable(["/Applications/CodexBar.app/Contents/MacOS/CodexBar"], codexExecutable), false);
  assert.equal(hasMacCodexExecutable([codexExecutable], codexExecutable), true);
  assert.equal(
    hasMacCodexExecutable(
      [`${codexExecutable} --remote-debugging-address=127.0.0.1 --remote-debugging-port=43123`],
      codexExecutable,
    ),
    true,
  );
});

test("Windows polls reuse a failed process scan for 15 seconds but follow a new port file at once", {
  skip: process.platform === "win32" ? "a shell script stands in for powershell.exe" : false,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-windows-scan-"));
  const originalDirectory = process.cwd();
  const originalPlatform = process.platform;
  const originalPath = process.env.PATH;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const originalSystemRoot = process.env.SystemRoot;
  const server = createServer((request, response) => {
    const { port } = server.address() as AddressInfo;
    const target = { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/main` };
    response.end(JSON.stringify(request.url === "/json/list" ? [target] : {}));
  });
  const sockets = new WebSocketServer({ server });
  let evaluations = 0;
  sockets.on("connection", (socket) =>
    socket.on("message", (raw) => {
      evaluations++;
      socket.send(JSON.stringify({ id: JSON.parse(String(raw)).id, result: { result: { value: true } } }));
    }),
  );
  const bridge = new CodexMicroRendererBridge(() => {});
  context.after(async () => {
    bridge.close();
    Object.defineProperty(process, "platform", { value: originalPlatform });
    process.chdir(originalDirectory);
    process.env.PATH = originalPath;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    if (originalSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = originalSystemRoot;
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.close();
    await rm(directory, { recursive: true, force: true });
  });

  const scans = join(directory, "scans");
  await writeFile(scans, "");
  await writeFile(
    join(directory, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
    `#!/bin/sh\necho scan >> "${scans}"\necho __CODEX_DECK_NOT_RUNNING__\n`,
    { mode: 0o755 },
  );
  delete process.env.SystemRoot;
  const scanCount = async () => (await readFile(scans, "utf8")).split("\n").length - 1;
  process.env.PATH = `${directory}${delimiter}${originalPath}`;
  // Windows state paths use backslashes, which POSIX reads as one relative name; keep it inside the fixture.
  process.chdir(directory);
  process.env.LOCALAPPDATA = "state";
  Object.defineProperty(process, "platform", { value: "win32" });
  context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });

  const poll = () => bridge.sendEncoder(1);
  await assert.rejects(poll(), CodexNotRunningError);
  context.mock.timers.tick(14_999);
  await assert.rejects(poll(), CodexNotRunningError);
  assert.equal(await scanCount(), 1, "a poll within 15 seconds repeats the outcome without PowerShell");
  context.mock.timers.tick(1);
  await assert.rejects(poll(), CodexNotRunningError);
  assert.equal(await scanCount(), 2, "the scan runs again after 15 seconds");
  bridge.close();
  await assert.rejects(poll(), CodexNotRunningError);
  assert.equal(await scanCount(), 3, "closing the bridge forgets the outcome");

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const stateRoot = agentDeckStateRoot();
  await mkdir(stateRoot, { recursive: true });
  const portFile = join(stateRoot, "codex-micro-bridge.json");
  await writeFile(portFile, JSON.stringify({ port: (server.address() as AddressInfo).port }));
  await poll();
  assert.equal(evaluations, 1, "the next poll connects through the new port file");
  assert.equal(await scanCount(), 3);

  const connection = [...sockets.clients][0]!;
  const closed = once(connection, "close");
  connection.terminate();
  await closed;
  await rm(portFile);
  // Until the bridge notices the lost socket, a poll may still use it or fail with the disconnect.
  let outcome: unknown;
  for (let attempt = 0; attempt < 200 && !(outcome instanceof CodexNotRunningError); attempt++) {
    outcome = await poll().catch((error: unknown) => error);
  }
  assert.ok(outcome instanceof CodexNotRunningError);
  assert.equal(await scanCount(), 4, "a successful connection clears the earlier outcome");
});

test("Windows discovery rejects a stale state-file port without a Codex target and scans processes", {
  skip: process.platform === "win32" ? "a shell script stands in for powershell.exe" : false,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-windows-stale-port-"));
  const originalDirectory = process.cwd();
  const originalPlatform = process.platform;
  const originalPath = process.env.PATH;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  let realPort = 0;
  const realServer = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      request.url === "/json/list"
        ? JSON.stringify([
            { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${realPort}/main` },
          ])
        : "{}",
    );
  });
  const realSockets = new WebSocketServer({ server: realServer });
  let evaluations = 0;
  realSockets.on("connection", (socket) =>
    socket.on("message", (raw) => {
      evaluations++;
      socket.send(JSON.stringify({ id: JSON.parse(String(raw)).id, result: { result: { value: true } } }));
    }),
  );
  const decoyServer = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      request.url === "/json/list"
        ? JSON.stringify([
            { type: "page", url: "https://example.invalid/", webSocketDebuggerUrl: "ws://127.0.0.1:9/other" },
          ])
        : "{}",
    );
  });
  const bridge = new CodexMicroRendererBridge(() => {});
  context.after(async () => {
    bridge.close();
    Object.defineProperty(process, "platform", { value: originalPlatform });
    process.chdir(originalDirectory);
    process.env.PATH = originalPath;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    for (const socket of realSockets.clients) socket.terminate();
    realSockets.close();
    realServer.close();
    decoyServer.close();
    await rm(directory, { recursive: true, force: true });
  });
  realServer.listen(0, "127.0.0.1");
  await once(realServer, "listening");
  realPort = (realServer.address() as AddressInfo).port;
  decoyServer.listen(0, "127.0.0.1");
  await once(decoyServer, "listening");
  const decoyPort = (decoyServer.address() as AddressInfo).port;

  const scans = join(directory, "scans");
  await writeFile(scans, "");
  await writeFile(
    join(directory, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
    `#!/bin/sh\necho scan >> "${scans}"\necho "ChatGPT.exe --remote-debugging-address=127.0.0.1 --remote-debugging-port=${realPort}"\n`,
    { mode: 0o755 },
  );
  const originalSystemRoot = process.env.SystemRoot;
  context.after(() => {
    if (originalSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = originalSystemRoot;
  });
  delete process.env.SystemRoot;
  process.env.PATH = `${directory}${delimiter}${originalPath}`;
  process.chdir(directory);
  process.env.LOCALAPPDATA = "state";
  Object.defineProperty(process, "platform", { value: "win32" });
  const stateRoot = agentDeckStateRoot();
  await mkdir(stateRoot, { recursive: true });
  await writeFile(join(stateRoot, "codex-micro-bridge.json"), JSON.stringify({ port: decoyPort }));

  await bridge.sendEncoder(1);
  assert.equal(evaluations, 1, "the scanned Codex bridge is used instead of the stale state-file endpoint");
  assert.equal(await readFile(scans, "utf8"), "scan\n");
});

test("Windows discovery continues past candidates whose debug target list is invalid", {
  skip: process.platform === "win32" ? "a shell script stands in for powershell.exe" : false,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-windows-invalid-list-"));
  const originalDirectory = process.cwd();
  const originalPlatform = process.platform;
  const originalPath = process.env.PATH;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  let realPort = 0;
  let badPort = 0;
  let listMode: "404" | "html" | "invalid-json" = "404";
  const realServer = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      request.url === "/json/list"
        ? JSON.stringify([
            { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${realPort}/main` },
          ])
        : "{}",
    );
  });
  const realSockets = new WebSocketServer({ server: realServer });
  let evaluations = 0;
  realSockets.on("connection", (socket) =>
    socket.on("message", (raw) => {
      evaluations++;
      socket.send(JSON.stringify({ id: JSON.parse(String(raw)).id, result: { result: { value: true } } }));
    }),
  );
  const badServer = createServer((request, response) => {
    if (request.url === "/json/version") {
      response.setHeader("Content-Type", "application/json");
      response.end("{}");
      return;
    }
    if (listMode === "404") {
      response.statusCode = 404;
      response.end("Not found");
      return;
    }
    if (listMode === "html") {
      response.setHeader("Content-Type", "text/html");
      response.end("<!doctype html><title>Not Codex</title>");
      return;
    }
    response.setHeader("Content-Type", "application/json");
    response.end("{not json");
  });
  const bridges: CodexMicroRendererBridge[] = [];
  context.after(async () => {
    for (const bridge of bridges) bridge.close();
    Object.defineProperty(process, "platform", { value: originalPlatform });
    process.chdir(originalDirectory);
    process.env.PATH = originalPath;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    for (const socket of realSockets.clients) socket.terminate();
    realSockets.close();
    realServer.close();
    badServer.close();
    await rm(directory, { recursive: true, force: true });
  });
  realServer.listen(0, "127.0.0.1");
  await once(realServer, "listening");
  realPort = (realServer.address() as AddressInfo).port;
  badServer.listen(0, "127.0.0.1");
  await once(badServer, "listening");
  badPort = (badServer.address() as AddressInfo).port;

  const scans = join(directory, "scans");
  await writeFile(scans, "");
  await writeFile(
    join(directory, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
    `#!/bin/sh\necho scan >> "${scans}"\necho "ChatGPT.exe --remote-debugging-address=127.0.0.1 --remote-debugging-port=${badPort}"\necho "ChatGPT.exe --remote-debugging-address=127.0.0.1 --remote-debugging-port=${realPort}"\n`,
    { mode: 0o755 },
  );
  const originalSystemRoot = process.env.SystemRoot;
  context.after(() => {
    if (originalSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = originalSystemRoot;
  });
  delete process.env.SystemRoot;
  process.env.PATH = `${directory}${delimiter}${originalPath}`;
  process.chdir(directory);
  process.env.LOCALAPPDATA = "state";
  Object.defineProperty(process, "platform", { value: "win32" });
  const stateRoot = agentDeckStateRoot();
  await mkdir(stateRoot, { recursive: true });
  const portFile = join(stateRoot, "codex-micro-bridge.json");
  for (const mode of ["404", "html", "invalid-json"] as const) {
    listMode = mode;
    await writeFile(portFile, JSON.stringify({ port: badPort }));
    const bridge = new CodexMicroRendererBridge(() => {});
    bridges.push(bridge);
    const before = evaluations;
    await bridge.sendEncoder(1);
    assert.equal(evaluations, before + 1, `${mode} /json/list should fall through to a valid candidate`);
    bridge.close();
  }
  assert.equal((await readFile(scans, "utf8")).trim().split("\n").length, 3);
});

test("Windows process scanning adopts only loopback-bound debug commands", {
  skip: process.platform === "win32" ? "a shell script stands in for powershell.exe" : false,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-windows-loopback-"));
  const originalDirectory = process.cwd();
  const originalPlatform = process.platform;
  const originalPath = process.env.PATH;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  let realPort = 0;
  const createCodexServer = async () => {
    let port = 0;
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(
        request.url === "/json/list"
          ? JSON.stringify([
              { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/main` },
            ])
          : "{}",
      );
    });
    const sockets = new WebSocketServer({ server });
    let evaluations = 0;
    sockets.on("connection", (socket) =>
      socket.on("message", (raw) => {
        evaluations++;
        socket.send(JSON.stringify({ id: JSON.parse(String(raw)).id, result: { result: { value: true } } }));
      }),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
    return {
      server,
      sockets,
      port,
      get evaluations() {
        return evaluations;
      },
    };
  };
  const decoy = await createCodexServer();
  const real = await createCodexServer();
  realPort = real.port;
  const bridge = new CodexMicroRendererBridge(() => {});
  context.after(async () => {
    bridge.close();
    Object.defineProperty(process, "platform", { value: originalPlatform });
    process.chdir(originalDirectory);
    process.env.PATH = originalPath;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    for (const fixture of [decoy, real]) {
      for (const socket of fixture.sockets.clients) socket.terminate();
      fixture.sockets.close();
      fixture.server.close();
    }
    await rm(directory, { recursive: true, force: true });
  });

  await writeFile(
    join(directory, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
    [
      "#!/bin/sh",
      `echo "ChatGPT.exe --remote-debugging-port=${decoy.port}"`,
      `echo "ChatGPT.exe --remote-debugging-address=0.0.0.0 --remote-debugging-port=${decoy.port}"`,
      `echo "ChatGPT.exe --remote-debugging-address=127.0.0.1 --remote-debugging-port=${realPort}"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const originalSystemRoot = process.env.SystemRoot;
  context.after(() => {
    if (originalSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = originalSystemRoot;
  });
  delete process.env.SystemRoot;
  process.env.PATH = `${directory}${delimiter}${originalPath}`;
  process.chdir(directory);
  process.env.LOCALAPPDATA = "state";
  Object.defineProperty(process, "platform", { value: "win32" });

  await bridge.sendEncoder(1);
  assert.equal(decoy.evaluations, 0, "non-loopback and addressless debug sessions are never adopted");
  assert.equal(real.evaluations, 1);
});

test("macOS discovery reports CodexNotRunningError when watcher state has an executable but ps has no match", {
  skip: process.platform === "win32" ? "/bin/ps is unavailable on Windows" : false,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-macos-not-running-"));
  const originalPlatform = process.platform;
  const originalHome = process.env.HOME;
  const badServer = createServer((request, response) => {
    if (request.url === "/json/version") {
      response.setHeader("Content-Type", "application/json");
      response.end("{}");
      return;
    }
    response.statusCode = 404;
    response.end("Not found");
  });
  const bridge = new CodexMicroRendererBridge(() => {});
  context.after(async () => {
    bridge.close();
    Object.defineProperty(process, "platform", { value: originalPlatform });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    badServer.close();
    await rm(directory, { recursive: true, force: true });
  });

  process.env.HOME = directory;
  Object.defineProperty(process, "platform", { value: "darwin" });
  const stateRoot = agentDeckStateRoot();
  await mkdir(stateRoot, { recursive: true });
  await writeFile(
    join(stateRoot, "watcher-state.json"),
    JSON.stringify({
      lastGeneration: "123:Sat Aug 22 16:03:23 2026:/nonexistent/codex-deck-fixture/ChatGPT",
    }),
  );

  await assert.rejects(bridge.sendEncoder(1), CodexNotRunningError);

  badServer.listen(0, "127.0.0.1");
  await once(badServer, "listening");
  await writeFile(
    join(stateRoot, "codex-micro-bridge.json"),
    JSON.stringify({ port: (badServer.address() as AddressInfo).port }),
  );
  await assert.rejects(
    bridge.sendEncoder(1),
    CodexNotRunningError,
    "a stale port-file probe error must not mask a stopped macOS Codex process",
  );
});

test("Windows discovery keeps CodexNotRunningError even after a stale port-file probe error", {
  skip: process.platform === "win32" ? "a shell script stands in for powershell.exe" : false,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-windows-probe-not-running-"));
  const originalDirectory = process.cwd();
  const originalPlatform = process.platform;
  const originalPath = process.env.PATH;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  let versionRequests = 0;
  let listRequests = 0;
  const badServer = createServer((request, response) => {
    if (request.url === "/json/version") {
      versionRequests++;
      response.setHeader("Content-Type", "application/json");
      response.end("{}");
      return;
    }
    listRequests++;
    response.statusCode = 404;
    response.end("Not found");
  });
  const bridge = new CodexMicroRendererBridge(() => {});
  context.after(async () => {
    bridge.close();
    Object.defineProperty(process, "platform", { value: originalPlatform });
    process.chdir(originalDirectory);
    process.env.PATH = originalPath;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    badServer.close();
    await rm(directory, { recursive: true, force: true });
  });

  badServer.listen(0, "127.0.0.1");
  await once(badServer, "listening");
  const badPort = (badServer.address() as AddressInfo).port;
  const scans = join(directory, "scans");
  await writeFile(scans, "");
  await writeFile(
    join(directory, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
    `#!/bin/sh\necho scan >> "${scans}"\necho __CODEX_DECK_NOT_RUNNING__\n`,
    { mode: 0o755 },
  );
  const originalSystemRoot = process.env.SystemRoot;
  context.after(() => {
    if (originalSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = originalSystemRoot;
  });
  delete process.env.SystemRoot;
  process.env.PATH = `${directory}${delimiter}${originalPath}`;
  process.chdir(directory);
  process.env.LOCALAPPDATA = "state";
  Object.defineProperty(process, "platform", { value: "win32" });
  const stateRoot = agentDeckStateRoot();
  await mkdir(stateRoot, { recursive: true });
  await writeFile(join(stateRoot, "codex-micro-bridge.json"), JSON.stringify({ port: badPort }));

  await assert.rejects(bridge.sendEncoder(1), CodexNotRunningError);
  assert.equal(versionRequests, 1);
  assert.equal(listRequests, 1, "the stale port file must have failed /json/list before process scanning");
  assert.equal(await readFile(scans, "utf8"), "scan\n");

  await assert.rejects(bridge.sendEncoder(1), CodexNotRunningError);
  assert.equal(await readFile(scans, "utf8"), "scan\n", "the cached failure must preserve CodexNotRunningError");
});

test("process discovery skips out-of-range debug ports without probing them", {
  skip: process.platform === "win32" ? "a shell script stands in for powershell.exe" : false,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-windows-port-bounds-"));
  const originalDirectory = process.cwd();
  const originalPlatform = process.platform;
  const originalPath = process.env.PATH;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  let realPort = 0;
  const realServer = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      request.url === "/json/list"
        ? JSON.stringify([
            { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${realPort}/main` },
          ])
        : "{}",
    );
  });
  const realSockets = new WebSocketServer({ server: realServer });
  let evaluations = 0;
  realSockets.on("connection", (socket) =>
    socket.on("message", (raw) => {
      evaluations++;
      socket.send(JSON.stringify({ id: JSON.parse(String(raw)).id, result: { result: { value: true } } }));
    }),
  );
  const originalFetch = globalThis.fetch;
  const probedUrls: string[] = [];
  context.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    probedUrls.push(String(input));
    return originalFetch(input, init);
  });
  const bridge = new CodexMicroRendererBridge(() => {});
  context.after(async () => {
    bridge.close();
    Object.defineProperty(process, "platform", { value: originalPlatform });
    process.chdir(originalDirectory);
    process.env.PATH = originalPath;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    for (const socket of realSockets.clients) socket.terminate();
    realSockets.close();
    realServer.close();
    await rm(directory, { recursive: true, force: true });
  });

  realServer.listen(0, "127.0.0.1");
  await once(realServer, "listening");
  realPort = (realServer.address() as AddressInfo).port;
  await writeFile(
    join(directory, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
    [
      "#!/bin/sh",
      'echo "ChatGPT.exe --remote-debugging-address=127.0.0.1 --remote-debugging-port=0"',
      'echo "ChatGPT.exe --remote-debugging-address=127.0.0.1 --remote-debugging-port=70000"',
      `echo "ChatGPT.exe --remote-debugging-address=127.0.0.1 --remote-debugging-port=${realPort}"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const originalSystemRoot = process.env.SystemRoot;
  context.after(() => {
    if (originalSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = originalSystemRoot;
  });
  delete process.env.SystemRoot;
  process.env.PATH = `${directory}${delimiter}${originalPath}`;
  process.chdir(directory);
  process.env.LOCALAPPDATA = "state";
  Object.defineProperty(process, "platform", { value: "win32" });

  await bridge.sendEncoder(1);
  assert.equal(evaluations, 1);
  assert.deepEqual(probedUrls, [`http://127.0.0.1:${realPort}/json/version`, `http://127.0.0.1:${realPort}/json/list`]);
});

test("Windows discovery uses the canonical PowerShell path from SystemRoot and macOS invokes /bin/ps -ww with a 4 MiB buffer", {
  skip: process.platform === "win32" ? "/bin/ps is unavailable on Windows" : false,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-exec-hardening-"));
  const originalDirectory = process.cwd();
  const originalPlatform = process.platform;
  const originalHome = process.env.HOME;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const originalSystemRoot = process.env.SystemRoot;
  const calls: Array<{ file: string; args: string[]; maxBuffer?: number }> = [];
  const bridge = new CodexMicroRendererBridge(() => {});
  context.after(async () => {
    bridge.close();
    context.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", { value: originalPlatform });
    process.chdir(originalDirectory);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    if (originalSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = originalSystemRoot;
    await rm(directory, { recursive: true, force: true });
  });
  context.mock.method(childProcess, "execFile", ((
    file: string,
    args: string[],
    options: { maxBuffer?: number },
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    calls.push({ file, args: [...args], ...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}) });
    if (file === "/bin/ps") {
      callback(null, "", "");
      return {} as childProcess.ChildProcess;
    }
    callback(null, "__CODEX_DECK_NOT_RUNNING__\n", "");
    return {} as childProcess.ChildProcess;
  }) as typeof childProcess.execFile);
  syncBuiltinESMExports();

  process.chdir(directory);
  process.env.LOCALAPPDATA = "state";
  Object.defineProperty(process, "platform", { value: "win32" });
  delete process.env.SystemRoot;
  await assert.rejects(bridge.sendEncoder(1), CodexNotRunningError);
  assert.equal(calls[0]?.file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");

  bridge.close();
  process.env.SystemRoot = "C:\\CustomWindows";
  await assert.rejects(bridge.sendEncoder(1), CodexNotRunningError);
  assert.equal(calls[1]?.file, "C:\\CustomWindows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");

  bridge.close();
  process.env.HOME = directory;
  Object.defineProperty(process, "platform", { value: "darwin" });
  const stateRoot = agentDeckStateRoot();
  await mkdir(stateRoot, { recursive: true });
  await writeFile(
    join(stateRoot, "watcher-state.json"),
    JSON.stringify({ lastGeneration: "123:Sat Aug 22 16:03:23 2026:/Applications/ChatGPT.app/Contents/MacOS/ChatGPT" }),
  );
  await assert.rejects(bridge.sendEncoder(1), CodexNotRunningError);
  assert.deepEqual(calls[2], {
    file: "/bin/ps",
    args: ["-ww", "-axo", "command="],
    maxBuffer: 4 * 1024 * 1024,
  });
});

test("process discovery anchors --remote-debugging-port on both ends and accepts = and space forms", {
  skip: process.platform === "win32" ? "/bin/ps is unavailable on Windows" : false,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-port-regex-"));
  const originalPlatform = process.platform;
  const originalHome = process.env.HOME;
  const executablePath = "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT";
  let realPort = 0;
  const realServer = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      request.url === "/json/list"
        ? JSON.stringify([
            { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${realPort}/main` },
          ])
        : "{}",
    );
  });
  const realSockets = new WebSocketServer({ server: realServer });
  let evaluations = 0;
  realSockets.on("connection", (socket) =>
    socket.on("message", (raw) => {
      evaluations++;
      socket.send(JSON.stringify({ id: JSON.parse(String(raw)).id, result: { result: { value: true } } }));
    }),
  );
  const bridge = new CodexMicroRendererBridge(() => {});
  context.after(async () => {
    bridge.close();
    context.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", { value: originalPlatform });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    for (const socket of realSockets.clients) socket.terminate();
    realSockets.close();
    realServer.close();
    await rm(directory, { recursive: true, force: true });
  });
  realServer.listen(0, "127.0.0.1");
  await once(realServer, "listening");
  realPort = (realServer.address() as AddressInfo).port;
  const decoyPort = realPort === 9222 ? 9223 : 9222;
  let psLines: string[] = [];
  context.mock.method(childProcess, "execFile", ((
    file: string,
    _args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    if (file === "/bin/ps") callback(null, `${psLines.join("\n")}\n`, "");
    else callback(new Error(`unexpected command: ${file}`), "", "");
    return {} as childProcess.ChildProcess;
  }) as typeof childProcess.execFile);
  syncBuiltinESMExports();
  const originalFetch = globalThis.fetch;
  const probedUrls: string[] = [];
  context.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    probedUrls.push(String(input));
    return originalFetch(input, init);
  });

  process.env.HOME = directory;
  Object.defineProperty(process, "platform", { value: "darwin" });
  const stateRoot = agentDeckStateRoot();
  await mkdir(stateRoot, { recursive: true });
  await writeFile(
    join(stateRoot, "watcher-state.json"),
    JSON.stringify({ lastGeneration: `123:Sat Aug 22 16:03:23 2026:${executablePath}` }),
  );

  psLines = [
    `${executablePath} --remote-debugging-address=127.0.0.1 --other--remote-debugging-port=${decoyPort}`,
    `${executablePath} --remote-debugging-address=127.0.0.1 --remote-debugging-port=${decoyPort}abc`,
    `${executablePath} --remote-debugging-address=127.0.0.1 --remote-debugging-port=${realPort}`,
  ];
  await bridge.sendEncoder(1);
  assert.equal(evaluations, 1);
  assert.deepEqual(probedUrls, [`http://127.0.0.1:${realPort}/json/version`, `http://127.0.0.1:${realPort}/json/list`]);

  bridge.close();
  probedUrls.length = 0;
  psLines = [
    `${executablePath} --remote-debugging-address=127.0.0.1 --other--remote-debugging-port=${decoyPort}`,
    `${executablePath} --remote-debugging-address=127.0.0.1 --remote-debugging-port=${decoyPort}abc`,
    `${executablePath} --remote-debugging-address=127.0.0.1 --remote-debugging-port ${realPort}`,
  ];
  await bridge.sendEncoder(1);
  assert.equal(evaluations, 2);
  assert.deepEqual(probedUrls, [`http://127.0.0.1:${realPort}/json/version`, `http://127.0.0.1:${realPort}/json/list`]);
});

test("macOS state-file readers reject symlinks, FIFOs, and oversized files without probing spoofed ports", {
  skip: process.platform === "win32" ? "POSIX symlinks and FIFOs require a POSIX platform" : false,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-state-file-hardening-"));
  const originalPlatform = process.platform;
  const originalHome = process.env.HOME;
  let psCalls = 0;
  let decoyHits = 0;
  const decoyServer = createServer((_request, response) => {
    decoyHits++;
    response.statusCode = 404;
    response.end();
  });
  const bridge = new CodexMicroRendererBridge(() => {});
  context.after(async () => {
    bridge.close();
    context.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", { value: originalPlatform });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    decoyServer.close();
    await rm(directory, { recursive: true, force: true });
  });
  context.mock.method(childProcess, "execFile", ((
    file: string,
    _args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    if (file === "/bin/ps") psCalls++;
    callback(null, "", "");
    return {} as childProcess.ChildProcess;
  }) as typeof childProcess.execFile);
  syncBuiltinESMExports();
  decoyServer.listen(0, "127.0.0.1");
  await once(decoyServer, "listening");
  const decoyPort = (decoyServer.address() as AddressInfo).port;

  process.env.HOME = directory;
  Object.defineProperty(process, "platform", { value: "darwin" });
  const stateRoot = agentDeckStateRoot();
  await mkdir(stateRoot, { recursive: true });
  const portFile = join(stateRoot, "codex-micro-bridge.json");
  const watcherFile = join(stateRoot, "watcher-state.json");
  const portTarget = join(directory, "real-bridge.json");
  const watcherTarget = join(directory, "real-watcher.json");
  await writeFile(portTarget, JSON.stringify({ port: decoyPort }));
  await writeFile(
    watcherTarget,
    JSON.stringify({ lastGeneration: "123:Sat Aug 22 16:03:23 2026:/Applications/ChatGPT.app/Contents/MacOS/ChatGPT" }),
  );
  await writeFile(watcherFile, JSON.stringify({ lastGeneration: null }));

  await symlink(portTarget, portFile);
  await assert.rejects(bridge.sendEncoder(1), CodexNotRunningError);
  assert.equal(decoyHits, 0, "symlinked port file must not be followed");

  await rm(portFile);
  await writeFile(portFile, JSON.stringify({ port: decoyPort, pad: "x".repeat(65 * 1024) }));
  await assert.rejects(bridge.sendEncoder(1), CodexNotRunningError);
  assert.equal(decoyHits, 0, "oversized port file must not be read");

  await rm(portFile);
  childProcess.execFileSync("/usr/bin/mkfifo", [portFile]);
  await assert.rejects(bridge.sendEncoder(1), CodexNotRunningError);
  assert.equal(decoyHits, 0, "FIFO port file must not block or be read");

  await rm(portFile);
  await rm(watcherFile);
  await symlink(watcherTarget, watcherFile);
  await assert.rejects(bridge.sendEncoder(1), /Codex launcher state is unavailable\./);
  assert.equal(psCalls, 0, "symlinked watcher state must not be followed");

  await rm(watcherFile);
  await writeFile(
    watcherFile,
    JSON.stringify({
      lastGeneration: "123:Sat Aug 22 16:03:23 2026:/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
      pad: "x".repeat(65 * 1024),
    }),
  );
  await assert.rejects(bridge.sendEncoder(1), /Codex launcher state is unavailable\./);
  assert.equal(psCalls, 0, "oversized watcher state must not be read");

  await rm(watcherFile);
  childProcess.execFileSync("/usr/bin/mkfifo", [watcherFile]);
  await assert.rejects(bridge.sendEncoder(1), /Codex launcher state is unavailable\./);
  assert.equal(psCalls, 0, "FIFO watcher state must not block or be read");
});

test("pinned sendAgent acknowledges canonical rollouts without activeCatalog while isolating temporary and untrusted entries", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-pinned-ack-"));
  const originalHome = process.env.HOME;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const originalCodexHome = process.env.CODEX_HOME;
  const canonicalId = "10000000-0000-4000-8000-000000000101";
  const temporaryId = "10000000-0000-4000-8000-000000000102";
  const untrustedDirectId = "10000000-0000-4000-8000-000000000103";
  const untrustedNativeId = "10000000-0000-4000-8000-000000000104";
  const sessionsDir = join(directory, "codex-home", "sessions");
  await mkdir(sessionsDir, { recursive: true });
  for (const id of [canonicalId, temporaryId, untrustedDirectId, untrustedNativeId]) {
    await writeFile(
      join(sessionsDir, `rollout-now-${id}.jsonl`),
      '{"type":"event_msg","payload":{"type":"task_complete"}}\n',
    );
  }

  let port = 0;
  const baseLayout: MicroSnapshot["layout"] = {
    version: 1,
    slots: {
      ACT06: { keycapId: "FAST" },
      ACT07: { keycapId: "APPR" },
      ACT08: { keycapId: "REJ" },
      ACT09: { keycapId: "SPLIT" },
      ACT10_ACT11: { keycapId: "CODEX" },
      ACT12: { keycapId: "CODEX" },
    },
    analogStick: { up: {}, right: {}, down: {}, left: {} },
  };
  let nativeSnapshot: MicroSnapshot = {
    slots: [
      { id: 0, threadKey: `local:${canonicalId}`, title: "Canonical", status: "idle", selected: false },
      { id: 1, threadKey: `local:client-new-thread:${temporaryId}`, title: "Temp", status: "idle", selected: false },
      { id: 2, threadKey: `local:${untrustedDirectId}`, title: "Untrusted direct", status: "idle", selected: false },
      { id: 3, threadKey: `local:${untrustedNativeId}`, title: "Untrusted native", status: "idle", selected: false },
      { id: 4, threadKey: null, title: null, status: "off", selected: false },
      { id: 5, threadKey: null, title: null, status: "off", selected: false },
    ],
    layout: baseLayout,
    agentSource: "pinned",
    lightingAutoOff: "3-minutes",
    theme: "dark",
  };
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      request.url === "/json/list"
        ? JSON.stringify([
            { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/main` },
          ])
        : "{}",
    );
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket) =>
    socket.on("message", (raw) => {
      const request = JSON.parse(String(raw)) as { id: number; params?: { expression?: string } };
      const expression = request.params?.expression ?? "";
      const value = expression.includes("codex-micro-slot-signals-")
        ? nativeSnapshot
        : expression.includes("codex-micro-hid-event")
          ? true
          : "active";
      socket.send(JSON.stringify({ id: request.id, result: { result: { value } } }));
    }),
  );

  process.env.HOME = directory;
  process.env.LOCALAPPDATA = join(directory, "localappdata");
  process.env.CODEX_HOME = join(directory, "codex-home");
  const bridge = new CodexMicroRendererBridge(() => {});
  context.after(async () => {
    bridge.close();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.close();
    await rm(directory, { recursive: true, force: true });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as AddressInfo).port;
  const stateRoot = agentDeckStateRoot();
  await mkdir(stateRoot, { recursive: true });
  await writeFile(join(stateRoot, "codex-micro-bridge.json"), JSON.stringify({ port }));

  const statusOf = (snapshot: MicroSnapshot, id: string) =>
    snapshot.hostSessions?.find((session) => session.threadId === id)?.status;

  const initial = await bridge.refresh();
  assert.equal(statusOf(initial, canonicalId), "complete");
  assert.equal(statusOf(initial, temporaryId), "complete");
  assert.equal(statusOf(initial, untrustedDirectId), "complete");
  assert.equal(statusOf(initial, untrustedNativeId), "complete");

  // Pinned mode with activeCatalog absent: canonical local:<uuid> acknowledges completion.
  await bridge.sendAgent(0, 1, `local:${canonicalId}`);
  const afterCanonical = await bridge.refresh();
  assert.equal(statusOf(afterCanonical, canonicalId), "idle");
  assert.equal(afterCanonical.slots[0]?.status, "idle");

  // Pinned mode with activeCatalog absent: client-new-thread alias must remain unacknowledged.
  await bridge.sendAgent(1, 1, `local:client-new-thread:${temporaryId}`);
  const afterTemporary = await bridge.refresh();
  assert.equal(statusOf(afterTemporary, temporaryId), "complete");

  // Catalog candidate present without conversationId must remain unacknowledged in both direct and native paths.
  nativeSnapshot = {
    ...nativeSnapshot,
    activeCatalog: {
      complete: true,
      candidates: [
        {
          threadKey: `local:${untrustedDirectId}`,
          title: "Untrusted direct",
          status: "unread",
          selected: false,
          catalogIndex: 2,
        },
        {
          threadKey: `local:${untrustedNativeId}`,
          title: "Untrusted native",
          status: "unread",
          selected: false,
          catalogIndex: 3,
        },
      ],
    },
  };
  await bridge.sendAgent(2, 1, `local:${untrustedDirectId}`);
  assert.equal(statusOf(await bridge.refresh(), untrustedDirectId), "complete");

  nativeSnapshot = { ...nativeSnapshot, agentSource: "recent" };
  await bridge.sendAgent(3, 1, `local:${untrustedNativeId}`);
  assert.equal(statusOf(await bridge.refresh(), untrustedNativeId), "complete");
});

test("renderer bridge discovers hashed modules at runtime and keeps Codex field names no harness executes", async () => {
  const bridgeSource = await readFile(new URL("../src/codex/bridge.ts", import.meta.url), "utf8");
  const expressionsSource = await readFile(new URL("../src/codex/renderer-expressions.ts", import.meta.url), "utf8");
  const catalogSource = await readFile(new URL("../src/codex/active-catalog-expression.ts", import.meta.url), "utf8");
  const source = `${bridgeSource}\n${expressionsSource}\n${catalogSource}`;
  // Codex renderer contract names read only from live Codex data; the vm harnesses below cover the rest.
  for (const contract of ["task_status_display", "latest_turn_status_display", "has_unread_turn", "conversation_id"]) {
    assert.ok(source.includes(contract), `missing Codex renderer contract ${contract}`);
  }
  assert.doesNotMatch(source, /D90_rd6W|SFcKxWqG|DJFcGyy5/);
});

type CatalogHarness = {
  context: Context & Record<string | symbol, unknown>;
  descriptors: Map<string, unknown>;
  descriptorCalls: string[];
  setKeys: (keys: string[]) => void;
  setAttention: (key: string, value: unknown) => void;
  setInconsistentSidebar: () => void;
  setSidebarUnavailable: (unavailable: boolean) => void;
  setNamespace: (namespace: Record<string, unknown>) => void;
  useValidNamespace: () => void;
  poll: () => Promise<Record<string, unknown>>;
};

const catalogKey = (index: number): string => `local:10000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;

function createCatalogHarness(initialKeys: string[], sidebarShape: "legacy" | "split" = "legacy"): CatalogHarness {
  const descriptorCalls: string[] = [];
  const descriptors = new Map<string, unknown>();
  const state = {
    allSidebar: {
      allSidebarThreadKeys: [] as string[],
      pinnedThreadKeys: [] as string[],
      unpinnedThreadKeys: [] as string[],
    },
    readable: {} as Record<string, unknown>,
  };
  const atoms = new Map<unknown, unknown>();
  const allSidebarResolver = { resolve: () => "all-sidebar", createSubscriberAtom: () => null };
  const readableFamily = {
    resolve: (_node: unknown, _chain: unknown, key: string) => ({
      resolve: () => (key === "codex" ? "readable" : "missing"),
    }),
  };
  const taskFamily = {
    resolve: (_node: unknown, _chain: unknown, key: string) => {
      if (key !== "codex") descriptorCalls.push(key);
      return { resolve: () => `task:${key}` };
    },
  };
  const lightweightFamily = {
    resolve: (_node: unknown, _chain: unknown, key: string) => ({ resolve: () => `metadata:${key}` }),
  };
  const validNamespace: Record<string, unknown> = {
    ...(sidebarShape === "split" ? { lightweightFamily } : {}),
    allSidebarResolver,
    readableFamily,
    taskFamily,
  };
  let namespace = validNamespace;
  let savedSidebar: typeof state.allSidebar | null = null;
  let loaderCalls = 0;
  const context = createContext({
    TextEncoder,
    Symbol,
    Map,
    Set,
    Date: { now: () => context.now },
    now: 1_000,
    urls: ["app://-/assets/app-initial-a.js"],
    slots: Array.from({ length: 6 }, (_, id) => ({
      id,
      threadKey: null,
      title: `Native ${id}`,
      status: "idle",
      selected: false,
    })),
    loadModule: async () => {
      loaderCalls += 1;
      return namespace;
    },
    get loaderCalls() {
      return loaderCalls;
    },
    storeGet: (atom: unknown) => {
      if (atom === "all-sidebar") return state.allSidebar;
      if (atom === "readable") return state.readable;
      if (typeof atom === "string" && atom.startsWith("task:")) return descriptors.get(atom.slice(5));
      if (typeof atom === "string" && atom.startsWith("metadata:")) {
        const key = atom.slice(9);
        return descriptors.has(key) ? { kind: "local", key, conversationId: key.slice(-36) } : null;
      }
      return atoms.get(atom);
    },
  }) as Context & Record<string | symbol, unknown>;

  const setKeys = (keys: string[]): void => {
    state.allSidebar = {
      allSidebarThreadKeys: [...keys],
      pinnedThreadKeys: keys.slice(0, 1),
      unpinnedThreadKeys: keys.slice(1),
    };
    state.readable =
      sidebarShape === "split"
        ? {
            threadKeys: [...keys],
            threadStateKeys: [...keys],
            navigationThreadKeys: [...keys],
          }
        : {
            threadKeys: [...keys],
            threadAttentionStateByKey: new Map(keys.map((key, index) => [key, index === 1 ? "waiting" : "idle"])),
            threadRecencyAtByKey: new Map(keys.map((key, index) => [key, 1_000 + index])),
          };
    descriptors.clear();
    for (const [index, key] of keys.entries()) {
      descriptors.set(key, {
        kind: "local",
        key,
        conversation: {
          id: key.slice(-36),
          title: `Task ${index}`,
          threadRuntimeStatus: { type: index === 0 ? "active" : "idle" },
        },
      });
    }
  };
  setKeys(initialKeys);

  const expression = `(async () => {
    const urls = globalThis.urls;
    const found = { node: { store: { get: globalThis.storeGet } }, chain: new Map() };
    const slots = globalThis.slots;
    const toEpoch = (value) => typeof value === 'number' ? value : undefined;
    ${buildActiveCatalogDiscoveryExpression("(url) => globalThis.loadModule(url)")}
    return ${buildSnapshotPayloadExpression("{ slots, marker: 'base-six' }")};
  })()`;

  return {
    context,
    descriptors,
    descriptorCalls,
    setKeys,
    setAttention: (key, value) => {
      (state.readable.threadAttentionStateByKey as Map<string, unknown>).set(key, value);
    },
    setInconsistentSidebar: () => {
      state.allSidebar = {
        allSidebarThreadKeys: [...state.allSidebar.allSidebarThreadKeys],
        pinnedThreadKeys: [],
        unpinnedThreadKeys: state.allSidebar.allSidebarThreadKeys.slice(1),
      };
    },
    setSidebarUnavailable: (unavailable) => {
      if (unavailable) {
        savedSidebar = state.allSidebar;
        state.allSidebar = {} as typeof state.allSidebar;
      } else if (savedSidebar) {
        state.allSidebar = savedSidebar;
        savedSidebar = null;
      }
    },
    setNamespace: (value) => {
      namespace = value;
    },
    useValidNamespace: () => {
      namespace = validNamespace;
    },
    poll: () => runInContext(expression, context) as Promise<Record<string, unknown>>,
  };
}

test("active catalog discovery executes semantic normalization and preserves native status priority", async () => {
  const keys = [catalogKey(1), catalogKey(2), catalogKey(3)];
  const harness = createCatalogHarness(keys);
  const result = (await harness.poll()) as {
    activeCatalog?: { complete: boolean; candidates: Array<Record<string, unknown>> };
  };

  assert.equal(result.activeCatalog?.complete, true);
  assert.deepEqual(
    Array.from(result.activeCatalog?.candidates ?? [], ({ threadKey }) => threadKey),
    [keys[1], keys[0], keys[2]],
  );
  assert.equal(result.activeCatalog?.candidates[0]?.status, "awaiting-response");
  assert.equal(result.activeCatalog?.candidates[1]?.status, "working");
});

test("off-slot attention and approval states map properly and sort ahead of newer idle entries", async () => {
  const cases = [
    ["approval", "awaiting-approval"],
    ["awaiting-approval", "awaiting-approval"],
    ["awaiting_approval", "awaiting-approval"],
    ["attention", "attention"],
  ] as const;

  const localKeys = [...cases.map((_, index) => catalogKey(10 + index)), catalogKey(19)];
  const localHarness = createCatalogHarness(localKeys);
  localHarness.setAttention(localKeys[1]!, "idle");
  for (const [index, [raw]] of cases.entries()) {
    const key = localKeys[index]!;
    localHarness.setAttention(key, raw);
    localHarness.descriptors.set(key, {
      kind: "local",
      key,
      conversation: {
        id: key.slice(-36),
        title: `Local ${raw}`,
        threadRuntimeStatus: { type: index % 2 === 0 ? "active" : "idle" },
      },
    });
  }
  const localResult = (await localHarness.poll()) as {
    activeCatalog?: { complete: boolean; candidates: Array<Record<string, unknown>> };
  };
  assert.equal(localResult.activeCatalog?.complete, true);
  assert.deepEqual(
    Array.from(localResult.activeCatalog?.candidates ?? [], ({ threadKey, status }) => [threadKey, status]),
    [
      [localKeys[3], "attention"],
      [localKeys[2], "awaiting-approval"],
      [localKeys[1], "awaiting-approval"],
      [localKeys[0], "awaiting-approval"],
      [localKeys[4], "idle"],
    ],
  );

  const remoteKeys = [...cases.map((_, index) => catalogKey(20 + index)), catalogKey(29)];
  const remoteHarness = createCatalogHarness(remoteKeys);
  remoteHarness.setAttention(remoteKeys[1]!, "idle");
  for (const [index, [raw]] of cases.entries()) {
    const key = remoteKeys[index]!;
    remoteHarness.descriptors.set(key, {
      kind: "remote",
      key,
      task: {
        id: key.slice(-36),
        title: `Remote ${raw}`,
        task_status_display: { latest_turn_status_display: { turn_status: raw } },
      },
    });
  }
  const remoteResult = (await remoteHarness.poll()) as {
    activeCatalog?: { complete: boolean; candidates: Array<Record<string, unknown>> };
  };
  assert.equal(remoteResult.activeCatalog?.complete, true);
  assert.deepEqual(
    Array.from(remoteResult.activeCatalog?.candidates ?? [], ({ threadKey, status }) => [threadKey, status]),
    [
      [remoteKeys[3], "attention"],
      [remoteKeys[2], "awaiting-approval"],
      [remoteKeys[1], "awaiting-approval"],
      [remoteKeys[0], "awaiting-approval"],
      [remoteKeys[4], "idle"],
    ],
  );

  const nativeKeys = [catalogKey(30), catalogKey(31), catalogKey(32)];
  const nativeHarness = createCatalogHarness(nativeKeys);
  nativeHarness.setAttention(nativeKeys[0]!, "approval");
  nativeHarness.setAttention(nativeKeys[1]!, "idle");
  (nativeHarness.context.slots as Array<Record<string, unknown>>)[0] = {
    id: 0,
    threadKey: nativeKeys[0],
    title: "Native working",
    status: "working",
    selected: false,
    activityAt: 1_000,
  };
  (nativeHarness.context.slots as Array<Record<string, unknown>>)[1] = {
    id: 1,
    threadKey: nativeKeys[1],
    title: "Native attention",
    status: "attention",
    selected: false,
    activityAt: 1_001,
  };
  const nativeResult = (await nativeHarness.poll()) as {
    activeCatalog?: { complete: boolean; candidates: Array<Record<string, unknown>> };
  };
  assert.deepEqual(
    Array.from(nativeResult.activeCatalog?.candidates ?? [], ({ threadKey, status }) => [threadKey, status]),
    [
      [nativeKeys[1], "attention"],
      [nativeKeys[0], "working"],
      [nativeKeys[2], "idle"],
    ],
  );
});

test("split sidebar state keeps working chats beyond the six native slots with trusted identities", async () => {
  const keys = Array.from({ length: 8 }, (_, index) => catalogKey(index));
  const harness = createCatalogHarness(keys, "split");
  for (const [index, key] of keys.entries()) {
    harness.descriptors.set(key, {
      kind: "local",
      key,
      summary: {
        conversationId: key.slice(-36),
        hostId: index === 6 ? "remote-host" : "local",
        title: `Task ${index}`,
        recencyAt: 2_000 + index,
        threadRuntimeStatus: { type: index === 0 || index === 6 ? "active" : "idle" },
        hasUnreadTurn: index === 7,
      },
    });
  }
  (harness.context.slots as Array<Record<string, unknown>>)[0] = {
    id: 0,
    threadKey: keys[0],
    title: "Native task",
    status: "awaiting-approval",
    selected: true,
  };
  for (let poll = 0; poll < 3; poll += 1) {
    if (poll === 2) {
      // Installing the new plugin must not inherit the old renderer's failure
      // entry, even though the Codex app bundle itself has not changed.
      harness.context[Symbol.for("codex-deck-active-catalog-resolvers")] = {
        url: (harness.context.urls as string[])[0],
        failure: true,
        retryAt: 1_000_000,
      };
    }
    const result = (await harness.poll()) as {
      activeCatalog?: { complete: boolean; candidates: Array<Record<string, unknown>> };
    };
    assert.equal(result.activeCatalog?.complete, true);
    const candidates = result.activeCatalog!.candidates;
    assert.equal(candidates.length, 8);
    assert.deepEqual(
      Array.from(
        candidates.filter((item) => item.status !== "idle"),
        (item) => item.threadKey,
      ),
      [keys[7], keys[6], keys[0]],
    );
    const outsideNative = candidates.find((item) => item.threadKey === keys[6])!;
    assert.equal(outsideNative.status, "working");
    assert.equal(outsideNative.title, "Task 6");
    assert.equal(outsideNative.conversationId, keys[6]!.slice(-36));
    assert.equal(outsideNative.activityAt, 2_006);
    assert.equal(outsideNative.nativeSlot, undefined);
    assert.equal(candidates.find((item) => item.threadKey === keys[0])?.status, "awaiting-approval");
  }
});

test("more than 256 exact keys fail closed before per-key descriptor resolution", async () => {
  const harness = createCatalogHarness(Array.from({ length: 257 }, (_, index) => catalogKey(index)));
  const result = (await harness.poll()) as { slots: unknown[]; activeCatalog?: unknown; marker?: string };

  assert.equal(result.activeCatalog, undefined);
  assert.equal(result.slots.length, 6);
  assert.equal(result.marker, "base-six");
  assert.equal(harness.descriptorCalls.length, 0);
  const cache = harness.context[Symbol.for("codex-deck-active-catalog-resolvers")] as { failure?: boolean };
  assert.notEqual(cache.failure, true, "live catalog size must not poison semantic resolver discovery");
  harness.setKeys([catalogKey(1)]);
  assert.ok((await harness.poll()).activeCatalog, "a smaller next poll should be reconsidered immediately");
});

test("resolver incompatibility is negatively cached, then URL changes retry immediately", async () => {
  const harness = createCatalogHarness([catalogKey(1)]);
  harness.setNamespace({ incompatible: true });

  await harness.poll();
  await harness.poll();
  assert.equal(harness.context.loaderCalls, 1, "same URL should respect the retry deadline");

  harness.context.urls = ["app://-/assets/app-initial-b.js"];
  await harness.poll();
  assert.equal(harness.context.loaderCalls, 2, "a new app bundle must invalidate the failure immediately");
});

test("resolver failure retries after the deadline and success clears the failure entry", async () => {
  const key = catalogKey(1);
  const harness = createCatalogHarness([key]);
  harness.setNamespace({ incompatible: true });
  await harness.poll();

  harness.context.now = 16_000;
  harness.useValidNamespace();
  const result = (await harness.poll()) as { activeCatalog?: unknown };

  assert.ok(result.activeCatalog);
  const cache = harness.context[Symbol.for("codex-deck-active-catalog-resolvers")] as { failure?: boolean };
  assert.notEqual(cache.failure, true);
});

test("a failing cached resolver falls back to another resolver in the same module", async () => {
  const key = catalogKey(1);
  for (const failure of ["throw", "invalid"] as const) {
    const harness = createCatalogHarness([key]);
    let failing = false;
    const firstResolver = {
      resolve: () => {
        if (!failing) return "all-sidebar";
        if (failure === "throw") throw new Error("cached resolver failed");
        return "unexpected-sidebar";
      },
      createSubscriberAtom: () => null,
    };
    const secondResolver = {
      resolve: () => "all-sidebar",
      createSubscriberAtom: () => null,
    };
    const readableFamily = {
      resolve: (_node: unknown, _chain: unknown, keyName: string) => ({
        resolve: () => (keyName === "codex" ? "readable" : "missing"),
      }),
    };
    const taskFamily = {
      resolve: (_node: unknown, _chain: unknown, taskKey: string) => ({ resolve: () => `task:${taskKey}` }),
    };
    harness.setNamespace({ firstResolver, secondResolver, readableFamily, taskFamily });
    for (let poll = 0; poll < 3; poll += 1) {
      if (poll === 1) failing = true;
      const result = (await harness.poll()) as {
        activeCatalog?: { complete?: boolean; candidates?: unknown[] };
      };
      assert.equal(result.activeCatalog?.complete, true, `${failure} poll ${poll}`);
      assert.equal(result.activeCatalog?.candidates?.length, 1);
    }
    assert.equal(harness.context.loaderCalls, 2, `${failure} rediscovery updates the resolver cache once`);
  }
});

test("a transient descriptor miss omits one poll, retains success cache, and retries immediately", async () => {
  const keys = [catalogKey(1), catalogKey(2)];
  const harness = createCatalogHarness(keys);
  assert.ok((await harness.poll()).activeCatalog);
  const cacheKey = Symbol.for("codex-deck-active-catalog-resolvers");
  const successCache = harness.context[cacheKey];

  harness.descriptors.delete(keys[1]!);
  const missed = (await harness.poll()) as { slots: unknown[]; activeCatalog?: unknown };
  assert.equal(missed.activeCatalog, undefined);
  assert.equal(missed.slots.length, 6);
  assert.equal(harness.context[cacheKey], successCache);

  harness.descriptors.set(keys[1]!, {
    kind: "local",
    key: keys[1],
    conversation: { id: keys[1]!.slice(-36), title: "Restored" },
  });
  assert.ok((await harness.poll()).activeCatalog, "next poll should retry without resolver backoff");
});

test("a transient sidebar data mismatch skips one poll without poisoning resolver discovery", async () => {
  const keys = [catalogKey(1), catalogKey(2)];
  const harness = createCatalogHarness(keys);
  assert.ok((await harness.poll()).activeCatalog);

  harness.setSidebarUnavailable(true);
  const unavailable = (await harness.poll()) as { activeCatalog?: unknown };
  assert.equal(unavailable.activeCatalog, undefined);

  harness.setSidebarUnavailable(false);
  assert.ok((await harness.poll()).activeCatalog, "restored data retries immediately without resolver backoff");
});

test("a transient sidebar array mismatch skips one poll without poisoning resolver discovery", async () => {
  const keys = [catalogKey(1), catalogKey(2)];
  const harness = createCatalogHarness(keys);
  assert.ok((await harness.poll()).activeCatalog);

  harness.setInconsistentSidebar();
  const mismatched = (await harness.poll()) as { activeCatalog?: unknown };
  assert.equal(mismatched.activeCatalog, undefined);

  harness.setKeys(keys);
  assert.ok((await harness.poll()).activeCatalog, "restored data retries immediately without resolver backoff");
});

test("a transient missing sample descriptor skips one poll without poisoning resolver discovery", async () => {
  const keys = [catalogKey(1), catalogKey(2)];
  const harness = createCatalogHarness(keys);
  const sampleKey = keys[0]!;
  const sample = harness.descriptors.get(sampleKey);
  harness.descriptors.delete(sampleKey);
  const skipped = (await harness.poll()) as { activeCatalog?: unknown };
  assert.equal(skipped.activeCatalog, undefined);

  harness.descriptors.set(sampleKey, sample);
  assert.ok((await harness.poll()).activeCatalog, "the restored descriptor retries immediately without backoff");
});

test("active catalog titles skip blank values and use the next available fallback", async () => {
  const keys = [catalogKey(1), catalogKey(2)];
  const harness = createCatalogHarness(keys);
  harness.descriptors.set(keys[0]!, {
    kind: "local",
    key: keys[0]!,
    conversation: { id: keys[0]!.slice(-36), title: "   " },
    pendingWorktree: { label: "\t" },
    pendingThreadStart: { title: "Pending title" },
  });
  harness.descriptors.set(keys[1]!, {
    kind: "remote",
    key: keys[1]!,
    task: { title: "  " },
    title: "Descriptor title",
  });
  const result = (await harness.poll()) as {
    activeCatalog?: { candidates: Array<{ threadKey: string; title: string | null }> };
  };
  const titles = new Map(result.activeCatalog?.candidates.map((item) => [item.threadKey, item.title]));
  assert.equal(titles.get(keys[0]!), "Pending title");
  assert.equal(titles.get(keys[1]!), "Descriptor title");
});

test("pinned sidebar titles skip blank attributes and fall back to native titles", () => {
  const rows = [
    { key: catalogKey(1), title: "   ", aria: "Aria title", native: "Native title", expected: "Aria title" },
    { key: catalogKey(2), title: "", aria: "  ", native: "Native fallback", expected: "Native fallback" },
    { key: catalogKey(3), title: null, aria: "   ", native: "  ", expected: null },
  ];
  const document = {
    querySelectorAll: () =>
      rows.map((row) => ({
        getAttribute: (name: string) =>
          (
            ({
              "data-app-action-sidebar-thread-id": row.key,
              "data-app-action-sidebar-thread-title": row.title,
              "aria-label": row.aria,
              "data-app-action-sidebar-thread-pinned": "true",
            }) as Record<string, string | null>
          )[name] ?? null,
      })),
  } as unknown as Parameters<typeof readPinnedSidebarSlots>[0];
  const nativeSlots = rows.map((row, index) => ({
    id: index,
    threadKey: row.key,
    title: row.native,
    status: "idle",
    selected: false,
  }));
  const slots = readPinnedSidebarSlots(
    document,
    nativeSlots,
    rows.map((row) => row.key),
  );
  assert.deepEqual(
    slots?.slice(0, rows.length).map((slot) => slot.title),
    rows.map((row) => row.expected),
  );
});

test("64 KiB snapshot budget omits the optional catalog without truncating the base snapshot", async () => {
  const keys = Array.from({ length: 256 }, (_, index) => catalogKey(index));
  const harness = createCatalogHarness(keys);
  for (const [key, descriptor] of harness.descriptors) {
    (descriptor as { conversation: { title: string } }).conversation.title = "🚀".repeat(120);
    harness.descriptors.set(key, descriptor);
  }
  const result = (await harness.poll()) as { slots: unknown[]; marker?: string; activeCatalog?: unknown };

  assert.equal(result.activeCatalog, undefined);
  assert.equal(result.marker, "base-six");
  assert.equal(result.slots.length, 6);
});

/** Runs the real snapshot expression against a fake renderer whose React tree exposes one rate-limit query. */
function createUsageHarness(
  dataUpdatedAt: number,
  fetch: () => Promise<unknown>,
  options: { leadingQueries?: unknown[]; includeRateLimitQuery?: boolean } = {},
) {
  const clock = { now: 1_000_000_000 };
  // The expression imports its modules by asset URL; a data URL carries both the code and that asset name.
  const moduleUrl = `data:text/javascript,${encodeURIComponent(`
    export const definitions = {
      layout: { key: "codex-micro-layout", default: { version: 1, slots: {} } },
      agentSource: { key: "codex-micro-agent-source", default: "recent" },
    };
    export const bus = { handlers: new Map([["codex-micro-hid-event", new Set([1])]]), dispatchHostMessage() {} };
    export const resolver = { resolve: () => "slots", createSubscriberAtom() {} };
  `)}///assets/codex-micro-slot-signals-fixture.js`;
  const query = {
    queryKey: ["rate-limit-status"],
    fetch,
    state: {
      dataUpdatedAt,
      data: {
        rate_limit: {
          primary_window: { used_percent: 26, limit_window_seconds: 18_000, reset_at: 1_800_000_000 },
          secondary_window: { used_percent: 88, limit_window_seconds: 604_800, reset_at: 1_800_500_000 },
        },
        rate_limit_reset_credits: { available_count: 2, applicable_available_count: 1 },
      },
    },
  };
  const queries = [
    ...(options.leadingQueries ?? [{ queryKey: ["other"] }]),
    ...(options.includeRateLimitQuery === false ? [] : [query]),
  ];
  const client = {
    getQueryCache: () => ({ getAll: () => queries }),
    getQueryData: () => undefined,
  };
  const slots = Array.from({ length: 6 }, (_, id) => ({ id, threadKey: null, title: null, status: "off" }));
  const fiber = {
    memoizedProps: { value: new Map([["scope", { store: { get: () => slots } }]]) },
    dependencies: { firstContext: { memoizedValue: client, next: null } },
  };
  const root = { __reactContainer$fixture: fiber };
  const context = createContext({
    Map,
    TextEncoder,
    Date: { now: () => clock.now, parse: Date.parse },
    performance: { getEntriesByType: () => [] },
    getComputedStyle: () => ({ colorScheme: "dark", backgroundColor: "" }),
    document: {
      documentElement: { dataset: {}, className: "" },
      getElementById: () => root,
      querySelector: () => null,
      querySelectorAll: (selector: string) => (selector.includes("script[src]") ? [{ src: moduleUrl }] : []),
    },
  });
  return {
    clock,
    snapshot: async () => {
      const result: unknown = await runInContext(SNAPSHOT_EXPRESSION, context, {
        importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      return JSON.parse(JSON.stringify(result)) as MicroSnapshot;
    },
  };
}

test("the renderer snapshot extracts account limits and refreshes stale ones without waiting", async () => {
  let fetches = 0;
  const harness = createUsageHarness(999_985_000, () => {
    fetches += 1;
    return new Promise(() => {});
  });

  // Resolving at all proves the snapshot does not await the hanging fetch.
  assert.deepEqual((await harness.snapshot()).usage, {
    windows: [
      {
        id: "five-hour",
        kind: "five-hour",
        usedPercent: 26,
        remainingPercent: 74,
        windowDurationMins: 300,
        resetsAt: 1_800_000_000_000,
      },
      {
        id: "weekly",
        kind: "weekly",
        usedPercent: 88,
        remainingPercent: 12,
        windowDurationMins: 10_080,
        resetsAt: 1_800_500_000_000,
      },
    ],
    observedAt: 999_985_000,
    resetCreditsAvailable: 2,
    resetCreditsApplicable: 1,
  });
  assert.equal(fetches, 1, "data that is 15 seconds old starts one refresh");

  harness.clock.now += 14_999;
  await harness.snapshot();
  assert.equal(fetches, 1, "an unanswered refresh is not repeated within 15 seconds");
  harness.clock.now += 1;
  await harness.snapshot();
  assert.equal(fetches, 2);
});

test("the renderer snapshot does not refresh account limits younger than 15 seconds", async () => {
  const harness = createUsageHarness(999_985_001, async () => assert.fail("fresh limits must not be fetched"));
  assert.equal((await harness.snapshot()).usage?.windows.length, 2);
});

test("the renderer snapshot finds rate limits past unserializable query keys and ignores near-match keys", async () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const decoyState = {
    dataUpdatedAt: 999_999_000,
    data: {
      rate_limit: {
        primary_window: { used_percent: 99, limit_window_seconds: 18_000, reset_at: 1_900_000_000 },
      },
      rate_limit_reset_credits: { available_count: 9, applicable_available_count: 9 },
    },
  };
  const nearMatchQueries = [
    { queryKey: ["rate-limit-status", "extra"], state: decoyState },
    { queryKey: "rate-limit-status", state: decoyState },
    { queryKey: { 0: "rate-limit-status", length: 1 }, state: decoyState },
    { queryKey: null, state: decoyState },
    null,
  ];
  const unserializableQueries = [
    { queryKey: [1n] },
    { queryKey: [circular] },
    { queryKey: circular },
    {
      queryKey: [
        {
          toJSON() {
            throw new Error("unserializable queryKey");
          },
        },
      ],
    },
    {
      queryKey: {
        toJSON() {
          throw new Error("unserializable queryKey");
        },
      },
    },
  ];

  const harness = createUsageHarness(999_999_000, async () => assert.fail("fresh limits must not be fetched"), {
    leadingQueries: [...unserializableQueries, ...nearMatchQueries],
  });
  assert.deepEqual((await harness.snapshot()).usage, {
    windows: [
      {
        id: "five-hour",
        kind: "five-hour",
        usedPercent: 26,
        remainingPercent: 74,
        windowDurationMins: 300,
        resetsAt: 1_800_000_000_000,
      },
      {
        id: "weekly",
        kind: "weekly",
        usedPercent: 88,
        remainingPercent: 12,
        windowDurationMins: 10_080,
        resetsAt: 1_800_500_000_000,
      },
    ],
    observedAt: 999_999_000,
    resetCreditsAvailable: 2,
    resetCreditsApplicable: 1,
  });

  const unmatchedHarness = createUsageHarness(
    999_999_000,
    async () => assert.fail("unmatched queries must not be fetched"),
    {
      leadingQueries: [...unserializableQueries, ...nearMatchQueries],
      includeRateLimitQuery: false,
    },
  );
  assert.equal((await unmatchedHarness.snapshot()).usage, undefined);
});

test("renderer bridge prefers the main index document over macOS avatar surfaces", () => {
  const target = selectCodexMainTarget([
    { type: "page", url: "app://-/index.html?initialRoute=%2Favatar-overlay", webSocketDebuggerUrl: "ws://route" },
    {
      type: "page",
      url: "app://-/avatar-overlay-composition-surface.html?surfaceId=mascot-badge",
      webSocketDebuggerUrl: "ws://mascot",
    },
    {
      type: "page",
      url: "app://-/avatar-overlay-composition-surface.html?surfaceId=activity-slot-0",
      webSocketDebuggerUrl: "ws://slot",
    },
    { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://main" },
  ]);

  assert.equal(target?.webSocketDebuggerUrl, "ws://main");
});

test("renderer bridge rejects auxiliary-only renderer lists", () => {
  const target = selectCodexMainTarget([
    {
      type: "page",
      url: "app://-/avatar-overlay-composition-surface.html?surfaceId=mascot-badge",
      webSocketDebuggerUrl: "ws://mascot",
    },
  ]);

  assert.equal(target, undefined);
});

test("renderer evaluations retain their awaited promise until CDP has collected the result", () => {
  const expression = retainEvaluationPromise("(async () => true)()", 17);
  assert.match(expression, /__codexDeckPendingEvaluations/);
  assert.match(expression, /codex-deck-17/);
  assert.match(expression, /Promise\.resolve/);
  assert.match(expression, /setTimeout\(\(\) => store\.delete/);
  const namespaced = retainEvaluationPromise("Promise.resolve(true)", "bridge-a-1");
  assert.match(namespaced, /codex-deck-bridge-a-1/);
});

async function evaluateThreadActivation(
  threadKey: string,
  sidebarThreadIds: string[],
  activeSidebarThreadId: string | null,
  composerThreadId: string | null,
  composerVisible = true,
): Promise<unknown> {
  const element = (id: string) => ({
    getAttribute: (name: string) =>
      name === "data-app-action-sidebar-thread-id" || name === "data-above-composer-conversation-id" ? id : null,
    getClientRects: () => (composerVisible ? [{}] : []),
    matches: () => false,
    querySelector: () => null,
    closest: () => null,
    click: () => {},
  });
  const sidebarElements = sidebarThreadIds.map(element);
  let now = 0;
  return runInNewContext(buildEnsureThreadActivatedExpression(threadKey), {
    Date: { now: () => now },
    document: {
      querySelector: (selector: string) => {
        if (selector.includes('data-app-action-sidebar-thread-active="true"')) {
          return activeSidebarThreadId ? element(activeSidebarThreadId) : null;
        }
        if (selector.includes('aria-current="page"')) return null;
        if (selector.includes("data-above-composer-conversation-id")) {
          return composerThreadId ? element(composerThreadId) : null;
        }
        return null;
      },
      querySelectorAll: (selector: string) =>
        selector.includes("data-above-composer")
          ? composerThreadId
            ? [element(composerThreadId)]
            : []
          : sidebarElements,
    },
    setTimeout: (callback: () => void, duration: number) => {
      now += duration;
      queueMicrotask(callback);
    },
  }) as Promise<unknown>;
}

test("thread activation evaluator preserves host identity across sidebar and composer state", async () => {
  const threadId = "019fc4e4-4ecc-7f20-b7f5-855c11da7b37";
  const local = `local:${threadId}`;
  const remote = `remote:${threadId}`;

  assert.equal(await evaluateThreadActivation(threadId, [local, remote], null, threadId), "missing");
  assert.equal(await evaluateThreadActivation(local, [local, remote], null, threadId), "failed");
  assert.equal(await evaluateThreadActivation(local, [local, remote], local, threadId), "active");
  assert.equal(await evaluateThreadActivation(remote, [local, remote], remote, threadId), "active");
  assert.equal(await evaluateThreadActivation(local, [remote], remote, null), "missing");
  assert.equal(await evaluateThreadActivation(local, [threadId], threadId, null), "active");
  assert.equal(await evaluateThreadActivation(threadId, [local], null, threadId), "active");
  assert.equal(await evaluateThreadActivation(threadId, [local, local], local, threadId), "active");
  assert.equal(await evaluateThreadActivation(local, [], null, local), "active");
  assert.equal(await evaluateThreadActivation(local, [], null, local, false), "missing");
});

test("native action 5 maps the combined layout slot to Codex push-to-talk", () => {
  assert.equal(nativeActionKey("ACT10_ACT11"), "ACT10");
  assert.equal(nativeActionKey("ACT06"), "ACT06");
});

test("remote MIC keycaps use the native push-to-talk press/release sequence", async () => {
  const bridge = new CodexMicroRendererBridge(() => {});
  const actions: Array<Parameters<CodexMicroRendererBridge["sendAction"]>> = [];
  bridge.sendAction = async (...args) => {
    actions.push(args);
  };

  await bridge.runKeycap("MIC");
  assert.deepEqual(actions, [
    ["ACT10_ACT11", 1],
    ["ACT10_ACT11", 0],
  ]);
});

test("agent routing follows the stable thread identity when a cross-host slot is stale", () => {
  const snapshot = {
    slots: Array.from({ length: 6 }, (_, id) => ({
      id,
      threadKey: `local:00000000-0000-4000-8000-00000000000${id}`,
      title: `Task ${id}`,
      status: "idle",
      selected: false,
    })),
    layout: {
      version: 1,
      slots: {
        ACT06: { keycapId: "FAST" },
        ACT07: { keycapId: "APPR" },
        ACT08: { keycapId: "REJ" },
        ACT09: { keycapId: "SPLIT" },
        ACT10_ACT11: { keycapId: "CODEX" },
        ACT12: { keycapId: "CODEX" },
      },
      analogStick: { up: {}, right: {}, down: {}, left: {} },
    },
    agentSource: "priority",
    lightingAutoOff: "3-minutes",
    theme: "dark",
  } as MicroSnapshot;
  const movedThread = snapshot.slots[4]!.threadKey!;
  assert.deepEqual(resolveAgentDispatch(snapshot, 2, movedThread), {
    kind: "native",
    slot: 4,
    threadKey: movedThread,
  });
  const offDeckThread = "local:10000000-0000-4000-8000-000000000099";
  assert.deepEqual(resolveAgentDispatch(snapshot, 2, offDeckThread), {
    kind: "direct",
    slot: 2,
    threadKey: offDeckThread,
  });
});

test("direct off-six and pinned dispatch send exact thread keys and release remains a no-op", async () => {
  const bridge = new CodexMicroRendererBridge(() => {});
  const base = {
    slots: Array.from({ length: 6 }, (_, id) => ({
      id,
      threadKey: `local:00000000-0000-4000-8000-00000000000${id}`,
      title: `Task ${id}`,
      status: "idle",
      selected: false,
    })),
    layout: {
      version: 1,
      slots: {
        ACT06: { keycapId: "FAST" },
        ACT07: { keycapId: "APPR" },
        ACT08: { keycapId: "REJ" },
        ACT09: { keycapId: "SPLIT" },
        ACT10_ACT11: { keycapId: "CODEX" },
        ACT12: { keycapId: "CODEX" },
      },
      analogStick: { up: {}, right: {}, down: {}, left: {} },
    },
    agentSource: "recent",
    lightingAutoOff: "3-minutes",
    theme: "dark",
  } as MicroSnapshot;
  const events: unknown[] = [];
  const internal = bridge as unknown as {
    refresh: () => Promise<MicroSnapshot>;
    dispatch: (type: string, payload: object, handler: string) => Promise<void>;
    ensureThreadActivated: () => Promise<void>;
  };
  let failDispatch = false;
  internal.refresh = async () => base;
  internal.dispatch = async (_type, payload) => {
    events.push(payload);
    if (failDispatch) throw new Error("fixture direct dispatch failed");
  };
  internal.ensureThreadActivated = async () => {
    throw new Error("DOM fallback must not run");
  };
  const exact = "local:client-new-thread:10000000-0000-4000-8000-000000000099";

  await bridge.sendAgent(5, 1, exact);
  await bridge.sendAgent(5, 0, exact);
  const exactSignal = new AbortController().signal;
  await bridge.sendAgent(5, 1, exact, exactSignal);
  await bridge.sendAgent(5, 0, exact, exactSignal);

  base.agentSource = "pinned";
  const pinned = base.slots[2]!.threadKey!;
  await bridge.sendAgent(2, 1, pinned);
  await bridge.sendAgent(2, 0, pinned);
  const pinnedSignal = new AbortController().signal;
  await bridge.sendAgent(2, 1, pinned, pinnedSignal);
  await bridge.sendAgent(2, 0, pinned, pinnedSignal);

  failDispatch = true;
  const failedPinnedSignal = new AbortController().signal;
  await assert.rejects(bridge.sendAgent(2, 1, pinned, failedPinnedSignal), /fixture direct dispatch failed/);
  await bridge.sendAgent(2, 0, pinned, failedPinnedSignal);

  assert.deepEqual(events, [
    { event: { key: "AG05", act: 1, slot: 5, threadKey: exact } },
    { event: { key: "AG05", act: 1, slot: 5, threadKey: exact } },
    { event: { key: "AG02", act: 1, slot: 2, threadKey: pinned } },
    { event: { key: "AG02", act: 1, slot: 2, threadKey: pinned } },
    { event: { key: "AG02", act: 1, slot: 2, threadKey: pinned } },
  ]);
});

test("ensureThreadActivated disconnects on evaluate timeout or transport error and preserves the socket on missing or failed results", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-activation-disconnect-"));
  const originalHome = process.env.HOME;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const threadKey = "local:10000000-0000-4000-8000-000000000201";
  const nativeSnapshot: MicroSnapshot = {
    slots: [
      { id: 0, threadKey, title: "Task 0", status: "idle", selected: false },
      { id: 1, threadKey: null, title: null, status: "off", selected: false },
      { id: 2, threadKey: null, title: null, status: "off", selected: false },
      { id: 3, threadKey: null, title: null, status: "off", selected: false },
      { id: 4, threadKey: null, title: null, status: "off", selected: false },
      { id: 5, threadKey: null, title: null, status: "off", selected: false },
    ],
    layout: {
      version: 1,
      slots: {
        ACT06: { keycapId: "FAST" },
        ACT07: { keycapId: "APPR" },
        ACT08: { keycapId: "REJ" },
        ACT09: { keycapId: "SPLIT" },
        ACT10_ACT11: { keycapId: "CODEX" },
        ACT12: { keycapId: "CODEX" },
      },
      analogStick: { up: {}, right: {}, down: {}, left: {} },
    },
    agentSource: "recent",
    lightingAutoOff: "3-minutes",
    theme: "dark",
  };

  let port = 0;
  let connections = 0;
  let activationMode: "missing" | "failed" | "cdp-error" | "timeout" = "missing";
  let onActivationRequest: (() => void) | undefined;
  let currentSocket: WebSocket | undefined;
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      request.url === "/json/list"
        ? JSON.stringify([
            { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/main` },
          ])
        : "{}",
    );
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket) => {
    connections++;
    currentSocket = socket;
    socket.on("message", (raw) => {
      const request = JSON.parse(String(raw)) as { id: number; params?: { expression?: string } };
      const expression = request.params?.expression ?? "";
      if (expression.includes("codex-micro-slot-signals-")) {
        socket.send(JSON.stringify({ id: request.id, result: { result: { value: nativeSnapshot } } }));
        return;
      }
      if (expression.includes("codex-micro-hid-event")) {
        socket.send(JSON.stringify({ id: request.id, result: { result: { value: true } } }));
        return;
      }
      onActivationRequest?.();
      if (activationMode === "timeout") return;
      if (activationMode === "cdp-error") {
        socket.send(JSON.stringify({ id: request.id, error: { message: "fixture activation transport error" } }));
        return;
      }
      socket.send(JSON.stringify({ id: request.id, result: { result: { value: activationMode } } }));
    });
  });

  process.env.HOME = directory;
  process.env.LOCALAPPDATA = join(directory, "localappdata");
  const bridge = new CodexMicroRendererBridge(() => {});
  context.after(async () => {
    bridge.close();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.close();
    await rm(directory, { recursive: true, force: true });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as AddressInfo).port;
  const stateRoot = agentDeckStateRoot();
  await mkdir(stateRoot, { recursive: true });
  await writeFile(join(stateRoot, "codex-micro-bridge.json"), JSON.stringify({ port }));

  activationMode = "missing";
  const missingSignal = new AbortController().signal;
  await assert.rejects(bridge.sendAgent(0, 1, threadKey, missingSignal), /not present in this host's loaded sidebar/);
  await bridge.sendAgent(0, 0, threadKey, missingSignal);
  assert.equal(connections, 1, "a missing activation result preserves the open socket");

  activationMode = "failed";
  const failedSignal = new AbortController().signal;
  await assert.rejects(bridge.sendAgent(0, 1, threadKey, failedSignal), /did not activate the requested thread/);
  await bridge.sendAgent(0, 0, threadKey, failedSignal);
  assert.equal(connections, 1, "a failed activation result preserves the open socket");

  activationMode = "cdp-error";
  const cdpErrorClosed = once(currentSocket!, "close");
  const cdpErrorSignal = new AbortController().signal;
  await assert.rejects(bridge.sendAgent(0, 1, threadKey, cdpErrorSignal), /fixture activation transport error/);
  await cdpErrorClosed;
  await bridge.sendAgent(0, 0, threadKey, cdpErrorSignal);
  assert.equal(connections, 2, "a transport error during activation disconnects and forces a fresh socket");

  activationMode = "timeout";
  const timeoutClosed = once(currentSocket!, "close");
  const timeoutSignal = new AbortController().signal;
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let activationStarted!: () => void;
    const activationSeen = new Promise<void>((resolve) => {
      activationStarted = resolve;
    });
    onActivationRequest = activationStarted;
    const timedOutPress = bridge.sendAgent(0, 1, threadKey, timeoutSignal);
    await activationSeen;
    onActivationRequest = undefined;
    context.mock.timers.tick(5_000);
    await assert.rejects(timedOutPress, /Codex-Runtime-Antwort hat zu lange gedauert\./);
  } finally {
    onActivationRequest = undefined;
    context.mock.timers.reset();
  }
  await timeoutClosed;
  await bridge.sendAgent(0, 0, threadKey, timeoutSignal);
  assert.equal(connections, 3, "an evaluation timeout during activation disconnects and forces a fresh socket");
});

async function dispatchedMessages(
  send: (bridge: CodexMicroRendererBridge) => Promise<void>,
  activeHandlers: string[],
  discovery: "resources" | "dom" = "resources",
): Promise<unknown[]> {
  let expression = "";
  const bridge = new CodexMicroRendererBridge(() => {});
  const internal = bridge as unknown as {
    ensureConnected: () => Promise<void>;
    evaluate: (expression: string) => Promise<unknown>;
  };
  internal.ensureConnected = async () => {};
  internal.evaluate = async (value) => {
    expression = value;
    return true;
  };
  await send(bridge);
  const messages: unknown[] = [];
  const handlers = new Map(activeHandlers.map((name) => [name, new Set([() => {}])]));
  const bus = {
    handlers,
    dispatchHostMessage: (message: { type: string }) => {
      messages.push(message);
      if (message.type === "codex-micro-device-state-changed") {
        for (const name of ["codex-micro-hid-event", "codex-micro-joystick-event"])
          handlers.set(name, new Set([() => {}]));
      }
    },
  };
  await runInNewContext(expression.replaceAll("import(", "loadModule("), {
    Map,
    Set,
    Date,
    setTimeout,
    document: {
      querySelectorAll: () => (discovery === "dom" ? [{ src: "app://-/assets/vscode-bus-test.js" }] : []),
    },
    performance: {
      getEntriesByType: () => (discovery === "resources" ? [{ name: "app://-/assets/vscode-bus-test.js" }] : []),
    },
    loadModule: async () => ({ bus }),
  });
  return JSON.parse(JSON.stringify(messages));
}

test("reasoning controls send the official native encoder rotation events", async () => {
  assert.deepEqual(
    await dispatchedMessages((bridge) => bridge.adjustReasoning("increase"), ["codex-micro-hid-event"]),
    [{ type: "codex-micro-hid-event", event: { key: "ENC_CC", act: 2, slot: null, threadKey: null } }],
  );
  assert.deepEqual(
    await dispatchedMessages((bridge) => bridge.adjustReasoning("decrease"), ["codex-micro-hid-event"]),
    [{ type: "codex-micro-hid-event", event: { key: "ENC_CW", act: 2, slot: null, threadKey: null } }],
  );
});

test("joystick input announces the Micro device before the first event when Codex has no handler yet", async () => {
  const messages = (await dispatchedMessages((bridge) => bridge.sendJoystick("down", 1), [])) as Array<{
    type: string;
  }>;
  assert.deepEqual(
    messages.map((message) => message.type),
    ["codex-micro-device-state-changed", "codex-micro-joystick-event"],
  );
  assert.deepEqual(messages[1], { type: "codex-micro-joystick-event", event: { angle: 0.25, distance: 1 } });
});

test("Micro input finds the Codex event bus from script tags when no resource entry lists it", async () => {
  assert.deepEqual(
    await dispatchedMessages((bridge) => bridge.sendJoystick("left", 0), ["codex-micro-joystick-event"], "dom"),
    [{ type: "codex-micro-joystick-event", event: { angle: 0.5, distance: 0 } }],
  );
});

test("manifest exposes both dedicated reasoning adjustment buttons", async () => {
  const manifest = JSON.parse(await readFile(new URL("../static/manifest.json", import.meta.url), "utf8")) as {
    Actions: Array<{ UUID: string }>;
    OS: Array<{ Platform: string }>;
  };
  const actions = new Set(manifest.Actions.map((action) => action.UUID));
  assert.equal(actions.has("com.xonika9.codex-deck.reasoning-down"), true);
  assert.equal(actions.has("com.xonika9.codex-deck.reasoning-up"), true);
  assert.equal(actions.has("com.xonika9.codex-deck.host-toggle"), true);
  assert.deepEqual(manifest.OS.map(({ Platform }) => Platform).sort(), ["mac", "windows"]);
});

const STANDALONE_KEYCAPS: ReadonlyArray<{ id: string; slug: string }> = [
  { id: "FAST", slug: "fast" },
  { id: "APPR", slug: "approve" },
  { id: "REJ", slug: "reject" },
  { id: "SPLIT", slug: "split" },
  { id: "NEW", slug: "new-task" },
  { id: "MIND+", slug: "reasoning-up" },
  { id: "MIND-", slug: "reasoning-down" },
  { id: "CODEX", slug: "codex" },
  { id: "BUG", slug: "bug" },
  { id: "OAI", slug: "openai-docs" },
  { id: "TERM", slug: "terminal" },
  { id: "DWN", slug: "download" },
  { id: "DEL", slug: "archive" },
  { id: "NAV", slug: "browser" },
  { id: "MAGIC", slug: "pin" },
  { id: "DIFF", slug: "diff" },
  { id: "PLAY", slug: "play" },
  { id: "GIT", slug: "git-commit" },
  { id: "BRCH", slug: "branch" },
  { id: "MRG", slug: "merge" },
  { id: "PR", slug: "pull-request" },
  { id: "PAINT", slug: "add-photos" },
  { id: "LAB", slug: "lab" },
  { id: "PARTY", slug: "side-chat" },
  { id: "TIME", slug: "tasks" },
  { id: "SETUP", slug: "settings" },
  { id: "FOLD", slug: "open-folder" },
  { id: "UPL", slug: "add-files" },
  { id: "APPS", slug: "skills" },
];

test("all official keycaps are covered by standalone or native actions", async () => {
  const manifest = JSON.parse(await readFile(new URL("../static/manifest.json", import.meta.url), "utf8")) as {
    Actions: Array<{ UUID: string }>;
  };
  const actions = new Set(manifest.Actions.map((action) => action.UUID));
  for (const keycap of STANDALONE_KEYCAPS) {
    assert.equal(actions.has(`com.xonika9.codex-deck.keycap-${keycap.slug}`), true, `missing ${keycap.id}`);
  }
  assert.deepEqual(
    OFFICIAL_KEYCAP_IDS.filter((id) => id !== "MIC" && !STANDALONE_KEYCAPS.some((keycap) => keycap.id === id)),
    [],
    "every official keycap except MIC needs a standalone action",
  );
  assert.equal(OFFICIAL_KEYCAP_IDS.length, 30, "Codex Micro ships 30 physical keycaps");
  assert.equal(new Set(OFFICIAL_KEYCAP_IDS).size, 30, "Codex Micro ships 30 unique physical keycaps");
  assert.equal(actions.has("com.xonika9.codex-deck.dictation"), true, "MIC uses the native press/release action");
});

async function runStandaloneKeycap(
  keycapId: "FAST" | "TERM",
  assets: Record<string, Record<string, unknown>>,
  sources: Record<string, string> = {},
): Promise<unknown> {
  let expression = "";
  const bridge = new CodexMicroRendererBridge(() => {});
  const internal = bridge as unknown as {
    ensureConnected: () => Promise<void>;
    evaluate: (expression: string) => Promise<unknown>;
  };
  internal.ensureConnected = async () => {};
  internal.evaluate = async (value) => {
    expression = value;
    return true;
  };
  await bridge.runKeycap(keycapId);
  return runInNewContext(expression.replaceAll("import(", "loadModule("), {
    URL,
    document: { querySelectorAll: () => [] },
    performance: { getEntriesByType: () => Object.keys(assets).map((name) => ({ name })) },
    fetch: async (url: string) => ({ text: async () => sources[url] ?? "" }),
    loadModule: async (url: string) => {
      const namespace = assets[url];
      if (!namespace) throw new Error(`unexpected import ${url}`);
      return namespace;
    },
  });
}

test("standalone command keycaps run through the live registry and the bridge's imported command runner", async () => {
  const commands: unknown[][] = [];
  const keycaps = (id: string) =>
    id === "FAST" ? { id, action: { type: "command", command: "codex.fastMode" } } : { id, action: null };
  const result = await runStandaloneKeycap(
    "FAST",
    {
      "app://-/assets/codex-micro-layout-test.js": { k: keycaps },
      "app://-/assets/codex-micro-bridge-test.js": {},
      "app://-/assets/runner-test.js": {
        z: (...args: unknown[]) => {
          commands.push(args);
          return true;
        },
      },
    },
    {
      "app://-/assets/codex-micro-bridge-test.js":
        'import { q as other, z as run$1 } from "./runner-test.js";\nexport function h(e){return run$1( e?.command ,"codex_micro_hid")}',
    },
  );
  assert.equal(result, true);
  assert.deepEqual(commands, [["codex.fastMode", "codex_micro_hid"]]);
});

test("standalone composer keycaps insert their registry text through the host message bus", async () => {
  const messages: unknown[] = [];
  const keycaps = (id: string) =>
    id === "TERM"
      ? { id, action: { type: "composer-text", text: "/terminal" } }
      : { id, action: { type: "command", command: "unused" } };
  await runStandaloneKeycap("TERM", {
    "app://-/assets/codex-micro-layout-test.js": { k: keycaps },
    "app://-/assets/vscode-api-test.js": { g: { dispatchHostMessage: (message: unknown) => messages.push(message) } },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(messages)), [
    { type: "codex-micro-insert-composer-text", text: "/terminal" },
  ]);
});

async function captureSnapshotExpression(Bridge = CodexMicroRendererBridge): Promise<string> {
  let expression = "";
  const bridge = new Bridge(() => {});
  const internal = bridge as unknown as {
    ensureConnected: () => Promise<void>;
    evaluate: (expression: string) => Promise<MicroSnapshot>;
  };
  internal.ensureConnected = async () => {};
  internal.evaluate = async (value) => {
    expression = value;
    throw new Error("snapshot captured");
  };
  await assert.rejects(bridge.refresh(), /snapshot captured/);
  return expression;
}

function snapshotContext(options: {
  definitions: Record<string, unknown>;
  store: { get: (atom: unknown) => unknown };
  document: Record<string, unknown>;
  resources: Array<{ name: string }>;
  getComputedStyle: (element: unknown) => { colorScheme?: string; backgroundColor: string };
  matchMedia?: (query: string) => { matches: boolean };
  exports?: Record<string, unknown>;
}): Context {
  const root = { __reactContainer$test: { memoizedProps: { value: new Map([["node", { store: options.store }]]) } } };
  return createContext({
    Map,
    Set,
    Symbol,
    TextEncoder,
    document: { getElementById: () => root, ...options.document },
    performance: { getEntriesByType: () => options.resources },
    getComputedStyle: options.getComputedStyle,
    matchMedia: options.matchMedia ?? (() => ({ matches: false })),
    loadModule: async () => ({
      definitions: options.definitions,
      slotResolver: { resolve: () => "slots", createSubscriberAtom: () => null },
      allSidebarResolver: { resolve: () => "sidebar", createSubscriberAtom: () => null },
      readableFamily: { resolve: () => ({ resolve: () => "readable" }) },
      bus: {
        handlers: new Map([["codex-micro-hid-event", new Set([() => {}])]]),
        dispatchHostMessage: () => {},
      },
      ...options.exports,
    }),
  });
}

async function runSnapshot(expression: string, context: Context): Promise<MicroSnapshot> {
  return JSON.parse(JSON.stringify(await runInContext(expression.replaceAll("import(", "loadModule("), context)));
}

test("renderer snapshot theme follows explicit markers, then page background, then the system preference", async () => {
  const expression = await captureSnapshotExpression();
  const themeFor = async (page: {
    htmlClass?: string;
    bodyTheme?: string;
    colorScheme?: string;
    background: string;
    systemDark?: boolean;
  }): Promise<string | undefined> => {
    const context = snapshotContext({
      definitions: {
        layout: { key: "codex-micro-layout", default: { version: 1, slots: {} } },
        agentSource: { key: "codex-micro-agent-source", default: "recent" },
      },
      store: {
        get: (atom) =>
          atom === "slots"
            ? Array.from({ length: 6 }, (_, id) => ({ id, threadKey: null, title: "", status: "off", selected: false }))
            : null,
      },
      document: {
        documentElement: { dataset: {}, className: page.htmlClass ?? "" },
        body: { dataset: page.bodyTheme ? { theme: page.bodyTheme } : {}, className: "" },
        querySelectorAll: () => [],
        querySelector: () => null,
      },
      resources: [{ name: "app://-/assets/codex-micro-slot-signals-test.js" }],
      getComputedStyle: () => ({ colorScheme: page.colorScheme ?? "", backgroundColor: page.background }),
      matchMedia: (query) => ({ matches: query === "(prefers-color-scheme: dark)" && page.systemDark === true }),
    });
    return (await runSnapshot(expression, context)).theme;
  };

  assert.equal(await themeFor({ htmlClass: "app theme-dark", background: "rgb(255, 255, 255)" }), "dark");
  assert.equal(await themeFor({ bodyTheme: "light", background: "rgb(0, 0, 0)", systemDark: true }), "light");
  assert.equal(await themeFor({ colorScheme: "dark", background: "rgb(255, 255, 255)" }), "dark");
  assert.equal(await themeFor({ htmlClass: "darkened", background: "rgb(250, 250, 250)" }), "light");
  assert.equal(await themeFor({ background: "rgb(24, 24, 27)" }), "dark");
  assert.equal(await themeFor({ background: "rgb(245, 245, 245)", systemDark: true }), "light");
  assert.equal(await themeFor({ background: "rgba(0, 0, 0, 0)", systemDark: true }), "dark");
  assert.equal(await themeFor({ background: "rgba(0, 0, 0, 0)", systemDark: false }), "light");
});

function settingsSnapshotContext(
  store: { get: (atom: unknown) => unknown },
  exports: Record<string, unknown>,
): Context {
  return snapshotContext({
    definitions: {
      layout: { key: "codex-micro-layout", default: { version: 1, slots: {} } },
      agentSource: { key: "codex-micro-agent-source", default: "pinned" },
      lightingAutoOff: { key: "codex-micro-lighting-auto-off", default: "3-minutes" },
    },
    store,
    document: {
      documentElement: { dataset: {}, className: "" },
      body: { dataset: {}, className: "" },
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    resources: [{ name: "app://-/assets/codex-micro-slot-signals-test.js" }],
    getComputedStyle: () => ({ colorScheme: "dark", backgroundColor: "rgb(0,0,0)" }),
    exports,
  });
}

const savedMicroSettings: Record<string, unknown> = {
  "codex-micro-layout": { version: 1, slots: { ACT06: { keycapId: "FAST" } } },
  "codex-micro-agent-source": "priority",
  "codex-micro-lighting-auto-off": "never",
};
const offSlots = Array.from({ length: 6 }, (_, id) => ({
  id,
  threadKey: null,
  title: "",
  status: "off",
  selected: false,
}));

test("renderer snapshot reads saved Micro settings through Codex's get-setting reader", async () => {
  const expression = await captureSnapshotExpression();
  function readMicroSetting(definition: { key: string; default: unknown }) {
    const discoveryMarker = "get-setting";
    return discoveryMarker && definition.key in savedMicroSettings
      ? savedMicroSettings[definition.key]
      : definition.default;
  }
  const snapshot = await runSnapshot(
    expression,
    settingsSnapshotContext({ get: (atom) => (atom === "slots" ? offSlots : null) }, { readMicroSetting }),
  );
  assert.deepEqual(
    { layout: snapshot.layout, agentSource: snapshot.agentSource, lightingAutoOff: snapshot.lightingAutoOff },
    {
      layout: { version: 1, slots: { ACT06: { keycapId: "FAST" } } },
      agentSource: "priority",
      lightingAutoOff: "never",
    },
  );
});

test("renderer snapshot falls back to store setting readers bound to the Codex store", async () => {
  const expression = await captureSnapshotExpression();
  const store = {
    values: new Map<unknown, unknown>([["slots", offSlots]]),
    get(atom: unknown) {
      return this.values.get(atom) ?? (typeof atom === "string" ? savedMicroSettings[atom] : undefined);
    },
  };
  // A store reader takes (get, definition); calling get unbound would lose the store and fall back to defaults.
  function readStoreSetting(get: (atom: unknown) => unknown, definition: { key: string; default: unknown }) {
    return get(definition.key) ?? definition.default;
  }
  const snapshot = await runSnapshot(expression, settingsSnapshotContext(store, { readStoreSetting }));
  assert.equal(snapshot.agentSource, "priority");
  assert.equal(snapshot.lightingAutoOff, "never");
});

test("bundled renderer snapshot uses live pinned rows, caches collapsed pins and ignores hidden composers", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-pinned-bundle-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outfile = join(directory, "bridge.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../src/codex/bridge.ts", import.meta.url))],
    outfile,
    ...buildOptions("plugin", true),
  });
  const { CodexMicroRendererBridge: BundledBridge } = await import(pathToFileURL(outfile).href);
  // The serialized sidebar function must execute without helpers from its Node bundle.
  const expression = await captureSnapshotExpression(BundledBridge);

  const nativeSlots = Array.from({ length: 6 }, (_, id) => ({
    id,
    threadKey: catalogKey(id),
    title: `Old pin ${id}`,
    status: "idle",
    selected: false,
    activityAt: 42,
  }));
  const definitions = {
    layout: { key: "codex-micro-layout", default: { version: 1, slots: {} } },
    agentSource: { key: "codex-micro-agent-source", default: "pinned" },
  };
  let semanticPinsEmpty = false;
  const store = {
    get: (atom: unknown) =>
      atom === "slots"
        ? nativeSlots
        : semanticPinsEmpty && atom === "sidebar"
          ? { allSidebarThreadKeys: [], pinnedThreadKeys: [], unpinnedThreadKeys: [] }
          : semanticPinsEmpty && atom === "readable"
            ? { threadKeys: [], threadStateKeys: [], navigationThreadKeys: [] }
            : null,
  };
  const row = (key: string, status: object) => ({
    getAttribute: (name: string) =>
      (
        ({
          "data-app-action-sidebar-thread-id": key,
          "data-app-action-sidebar-thread-title": `Live ${key}`,
          "data-app-action-sidebar-thread-active": key === active ? "true" : "false",
        }) as Record<string, string>
      )[name] ?? null,
    __reactFiber$test: { return: { memoizedProps: { statusState: status } } },
  });
  let rows: ReturnType<typeof row>[] = [];
  let active: string | null = null;
  let composers = [
    { getAttribute: () => catalogKey(90), getClientRects: () => [] },
    { getAttribute: () => catalogKey(91), getClientRects: () => [{}] },
  ];
  const resources = [{ name: "app://-/assets/codex-micro-slot-signals-test.js" }];
  const context = snapshotContext({
    definitions,
    store,
    document: {
      documentElement: { dataset: {}, className: "" },
      body: { dataset: {}, className: "" },
      querySelectorAll: (selector: string) =>
        selector.includes("thread-pinned") ? rows : selector.includes("data-above-composer") ? composers : [],
      querySelector: (selector: string) =>
        selector.includes('thread-active="true"') && active
          ? { getAttribute: () => active }
          : selector.includes("data-above-composer")
            ? composers[0]
            : null,
    },
    resources,
    getComputedStyle: () => ({ colorScheme: "dark", backgroundColor: "rgb(0,0,0)" }),
  });
  const poll = (): Promise<MicroSnapshot> => runSnapshot(expression, context);
  // Older sidebar markup has no pinned rows: native slots still work.
  let snapshot = await poll();
  assert.deepEqual(
    snapshot.slots.map((slot) => slot.threadKey),
    nativeSlots.map((slot) => slot.threadKey),
  );

  const states = [
    { type: "loading" },
    { type: "error" },
    { type: "approval" },
    { type: "response" },
    { type: "idle", unread: true },
    { type: "idle" },
  ];
  rows = states.map((state, index) => row(catalogKey(5 - index), state));
  rows.splice(1, 0, rows[0]!);
  rows.push(row(catalogKey(7), { type: "loading" }));
  active = catalogKey(5);
  snapshot = await poll();
  assert.deepEqual(
    snapshot.slots.map((slot) => slot.threadKey),
    states.map((_, index) => catalogKey(5 - index)),
  );
  assert.deepEqual(
    snapshot.slots.map((slot) => slot.status),
    ["working", "error", "awaiting-approval", "awaiting-response", "unread", "idle"],
  );
  assert.equal(snapshot.slots[0]?.title, `Live ${catalogKey(5)}`);
  assert.equal(snapshot.slots[0]?.activityAt, 42_000);
  assert.equal(snapshot.activeThreadKey, active);

  assert.equal(snapshot.slots[0]?.selected, true);
  rows = [];
  active = catalogKey(91);
  const collapsed = await poll();
  assert.equal(collapsed.activeThreadKey, active);
  assert.deepEqual(
    collapsed.slots,
    snapshot.slots.map((slot) => ({ ...slot, selected: false })),
  );
  definitions.agentSource.default = "recent";
  assert.deepEqual(
    (await poll()).slots.map((slot) => slot.threadKey),
    nativeSlots.map((slot) => slot.threadKey),
  );
  definitions.agentSource.default = "pinned";
  rows = [row(catalogKey(8), { type: "loading" })];
  assert.deepEqual(
    (await poll()).slots.map((slot) => slot.threadKey),
    [catalogKey(8), null, null, null, null, null],
  );
  active = null;
  composers = composers.slice(0, 1);
  assert.equal((await poll()).activeThreadKey, undefined);
  // Removing the final pin must clear the cached list even with no DOM rows.
  rows = [];
  semanticPinsEmpty = true;
  resources.push({ name: "app://-/assets/app-initial-test.js" });
  snapshot = await poll();
  assert.deepEqual(snapshot.activeCatalog?.candidates, []);
  assert.deepEqual(
    snapshot.slots.map((slot) => slot.status),
    Array(6).fill("off"),
  );
});
