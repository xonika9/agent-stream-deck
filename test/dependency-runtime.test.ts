import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { agentDeckStateRoot } from "../src/runtime/paths.js";
import assert from "node:assert/strict";
import { build, type Plugin } from "esbuild";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isBuiltin, SourceMap } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import type { applyRuntimeOverride, verifyMicroRuntime } from "#codex";
// @ts-expect-error Build options are shared with plain ESM release scripts.
import { buildOptions } from "../scripts/build-options.mjs";
import type { DeckController } from "#stream-deck";
import type { Fast } from "#stream-deck";

async function awaitAllSettled(tasks: readonly Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

let launcherDirectory: string;
let bundledVerifyMicroRuntime: typeof verifyMicroRuntime;
let bundledApplyRuntimeOverride: typeof applyRuntimeOverride;
before(async () => {
  launcherDirectory = await mkdtemp(join(tmpdir(), "codex-launcher-bundle-"));
  const outfile = join(launcherDirectory, "runtime.mjs");
  const result = await build({
    ...buildOptions("windows", true),
    stdin: {
      contents: "export { applyRuntimeOverride, verifyMicroRuntime } from './src/codex/runtime-override.ts';",
      loader: "ts",
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    },
    outfile,
    metafile: true,
  });
  assert.ok(
    Object.values(result.metafile!.outputs).every((output) =>
      output.imports.every(
        (dependency) =>
          !dependency.external ||
          isBuiltin(dependency.path) ||
          dependency.path === "bufferutil" ||
          dependency.path === "utf-8-validate",
      ),
    ),
    "Windows launcher runtime must bundle ws without external package dependencies",
  );
  ({ applyRuntimeOverride: bundledApplyRuntimeOverride, verifyMicroRuntime: bundledVerifyMicroRuntime } = await import(
    pathToFileURL(outfile).href
  ));
});
after(async () => {
  if (launcherDirectory) await rm(launcherDirectory, { recursive: true, force: true });
});

test("plugin maps preserve fault coordinates without release source text", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-deck-maps-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "fault.ts");
  const contents =
    'export function fail() {\n  const message = "DIAGNOSTIC_FAULT";\n  throw new Error(message);\n}\nfail();\n';
  await writeFile(source, contents);
  await awaitAllSettled(
    (
      [
        ["development", false],
        ["release", true],
      ] as const
    ).map(async ([mode, release]) => {
      const outfile = join(directory, mode, "plugin.mjs");
      await build({ ...buildOptions("plugin", release), entryPoints: [source], outfile });
      const javascript = await readFile(outfile, "utf8");
      assert.match(javascript, /sourceMappingURL=plugin\.mjs\.map/);
      const payload = JSON.parse(await readFile(`${outfile}.map`, "utf8"));
      for (const path of payload.sources) {
        assert.ok(!isAbsolute(path) && !/^(?:file:|[a-z]:)/i.test(path), "maps must use portable source paths");
      }
      if (release) assert.equal(payload.sourcesContent, undefined);
      else assert.deepEqual(payload.sourcesContent, [contents]);
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--input-type=module",
        "-e",
        `try { await import(${JSON.stringify(pathToFileURL(outfile).href)}); } catch (error) { process.stdout.write(error.stack); }`,
      ]);
      assert.match(stdout, /Error: DIAGNOSTIC_FAULT/);
      const position = /plugin\.mjs:(\d+):(\d+)/.exec(stdout);
      assert.ok(position, stdout);
      const original = new SourceMap(payload).findEntry(Number(position[1]) - 1, Number(position[2]) - 1);
      assert.ok("originalSource" in original, "the map must resolve the exception frame");
      assert.match(original.originalSource, /fault\.ts$/);
      assert.equal(original.originalLine, 2, "the exception must map to source line 3");
    }),
  );
});

test("bundled ESM actions retain SDK decoration and native press/release behavior", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-deck-actions-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const outfile = join(directory, "actions.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../src/stream-deck/actions.ts", import.meta.url))],
    outfile,
    ...buildOptions("plugin", true),
  });
  // A bundled SDK instance owns its own cwd-based logger. Keep its rotation
  // separate from SDK instances loaded by other test processes.
  const previousDirectory = process.cwd();
  let actions: { Fast: typeof Fast };
  try {
    process.chdir(directory);
    actions = (await import(pathToFileURL(outfile).href)) as { Fast: typeof Fast };
  } finally {
    process.chdir(previousDirectory);
  }
  const inputs: Array<[string, number]> = [];
  const controller = {
    sendMicroAction: async (slot: string, act: number) => {
      inputs.push([slot, act]);
    },
  } as unknown as DeckController;
  const action = new actions.Fast(controller);
  assert.equal(action.manifestId, "com.xonika9.codex-deck.fast");
  const event = { action: { showAlert: async () => assert.fail("native action unexpectedly failed") } };
  await action.onKeyDown(event as never);
  await action.onKeyUp(event as never);
  assert.deepEqual(inputs, [
    ["ACT06", 1],
    ["ACT06", 0],
  ]);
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

async function startCdpFixture(host: string, mode: "verify" | "override") {
  const server = new WebSocketServer({ host, port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let connections = 0;
  server.on("connection", (socket) => {
    connections++;
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw)) as { id: number; params?: { expression?: string } };
      const expression = message.params?.expression ?? "";
      const value =
        mode === "override"
          ? expression.includes("statsig-unavailable")
            ? { ready: true }
            : { slots: Array.from({ length: 6 }, () => ({})) }
          : { ready: true };
      socket.send(JSON.stringify({ id: message.id, result: { result: { value } } }));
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

test("runtime override rejects discovery redirects before contacting a redirect sink", async (context) => {
  let sinkRequests = 0;
  const sink = createServer((_request, response) => {
    sinkRequests++;
    response.setHeader("Content-Type", "application/json");
    response.end("[]");
  });
  const redirect = createServer((_request, response) => {
    response.statusCode = 302;
    response.setHeader(
      "Location",
      `http://127.0.0.1:${(sink.address() as import("node:net").AddressInfo).port}/json/list`,
    );
    response.end();
  });
  context.after(async () => {
    await new Promise<void>((resolve) => redirect.close(() => resolve()));
    await new Promise<void>((resolve) => sink.close(() => resolve()));
  });
  await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => redirect.listen(0, "127.0.0.1", resolve));
  const port = (redirect.address() as import("node:net").AddressInfo).port;
  await awaitAllSettled(
    [bundledApplyRuntimeOverride, bundledVerifyMicroRuntime].map(async (call) => {
      let guard: NodeJS.Timeout | undefined;
      try {
        await assert.rejects(
          Promise.race([
            call(port, 120),
            new Promise((_, reject) => {
              guard = setTimeout(() => reject(new Error("TEST_GUARD_EXPIRED")), 1_500);
            }),
          ]),
          (error) => error instanceof Error && !error.message.includes("TEST_GUARD_EXPIRED"),
        );
      } finally {
        clearTimeout(guard);
      }
    }),
  );
  assert.equal(sinkRequests, 0, "redirect targets must never be requested");
});

test("runtime override connects only to literal loopback ws destinations on the discovered port", async (context) => {
  const attempts = installOutboundSocketStub(context);
  const fixture = await startCdpFixture("127.0.0.1", "verify");
  const overrideFixture = await startCdpFixture("127.0.0.1", "override");
  const ipv6Fixture = await startCdpFixture("::1", "verify");
  let sinkConnections = 0;
  const sink = net.createServer((socket) => {
    sinkConnections++;
    socket.destroy();
  });
  context.after(async () => {
    await fixture.close();
    await overrideFixture.close();
    await ipv6Fixture.close();
    await new Promise<void>((resolve) => sink.close(() => resolve()));
  });
  await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
  const sinkPort = (sink.address() as import("node:net").AddressInfo).port;
  const targetsByPort = new Map<string, string>();
  context.mock.method(globalThis, "fetch", async (input: unknown) => {
    const url = String(input);
    assert.equal(url.endsWith("/json/list"), true);
    return new Response(
      JSON.stringify([
        {
          type: "page",
          url: "app://-/index.html",
          webSocketDebuggerUrl: targetsByPort.get(new URL(url).port) ?? "",
        },
      ]),
    );
  });

  const beforeAttempts = attempts.length;
  const beforeSink = sinkConnections;
  const negativeCases = [
    ["nonlocal name", (port: number) => `ws://localhost:${port}/main`],
    ["nonlocal domain", (port: number) => `ws://example.invalid:${port}/main`],
    ["wrong port", () => `ws://127.0.0.1:${sinkPort}/main`],
    ["credentials", (port: number) => `ws://user:secret@127.0.0.1:${port}/main`],
    ["wss scheme", (port: number) => `wss://127.0.0.1:${port}/main`],
  ] as const;
  await awaitAllSettled(
    negativeCases.map(async ([name, buildUrl]) => {
      const caseFixture = await startCdpFixture("127.0.0.1", "verify");
      targetsByPort.set(String(caseFixture.port), buildUrl(caseFixture.port));
      let guard: NodeJS.Timeout | undefined;
      try {
        await assert.rejects(
          Promise.race([
            bundledVerifyMicroRuntime(caseFixture.port, 120),
            new Promise((_, reject) => {
              guard = setTimeout(() => reject(new Error("TEST_GUARD_EXPIRED")), 2_000);
            }),
          ]),
          (error) => error instanceof Error && !error.message.includes("TEST_GUARD_EXPIRED"),
          name,
        );
        assert.equal(caseFixture.connections, 0, `${name} must not reach the fixture listener`);
      } finally {
        clearTimeout(guard);
        targetsByPort.delete(String(caseFixture.port));
        await caseFixture.close();
      }
    }),
  );
  assert.equal(attempts.length, beforeAttempts, "negative cases must not open an outbound socket");
  assert.equal(sinkConnections, beforeSink, "negative cases must not reach the redirect sink");

  targetsByPort.set(String(fixture.port), `ws://127.0.0.1:${fixture.port}/main`);
  assert.deepEqual(await bundledVerifyMicroRuntime(fixture.port, 1_000), { ready: true });
  assert.equal(fixture.connections, 1);

  targetsByPort.set(String(ipv6Fixture.port), `ws://[::1]:${ipv6Fixture.port}/main`);
  assert.deepEqual(await bundledVerifyMicroRuntime(ipv6Fixture.port, 1_000), { ready: true });
  assert.equal(ipv6Fixture.connections, 1);

  targetsByPort.set(String(overrideFixture.port), `ws://127.0.0.1:${overrideFixture.port}/main`);
  assert.deepEqual(await bundledApplyRuntimeOverride(overrideFixture.port, 1_000), {
    ready: true,
    slotsReady: true,
    slotCount: 6,
  });
  assert.equal(overrideFixture.connections, 1);
});

test("bundled plugin and actions contain rejected SDK connect, command, and alert failures", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-deck-failures-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const stub = join(directory, "sdk-stub.mjs");
  await writeFile(
    stub,
    `
    const events = (globalThis.__sdkEvents ??= []);
    const logger = {
      info: (message) => events.push(["info", message]),
      warn: (message) => events.push(["warn", message]),
      error: (...args) => events.push(["error", ...args]),
    };
    const streamDeck = {
      logger,
      settings: {
        onDidReceiveGlobalSettings: () => events.push(["global-settings"]),
        getGlobalSettings: async () => {
          events.push(["get-global-settings"]);
          return {};
        },
      },
      actions: {
        registerAction: () => events.push(["register-action"]),
        onTitleParametersDidChange: () => {
          events.push(["title-listener"]);
          return { dispose() {} };
        },
      },
      connect: async () => {
        events.push(["connect"]);
        throw new Error("STUB_CONNECT_SECRET");
      },
    };
    export default streamDeck;
    export const action = () => (target) => target;
    export class SingletonAction {}
    `,
  );
  const stubSdk = {
    name: "stub-sdk",
    setup(builder: { onResolve: (options: { filter: RegExp }, callback: () => { path: string }) => void }) {
      builder.onResolve({ filter: /^@elgato\/streamdeck$/ }, () => ({ path: stub }));
    },
  };
  await awaitAllSettled(
    (["plugin", "actions"] as const).map((entry) =>
      build({
        ...buildOptions("plugin", true),
        entryPoints: [
          fileURLToPath(
            new URL(`../src/${entry === "plugin" ? "plugin.ts" : "stream-deck/actions.ts"}`, import.meta.url),
          ),
        ],
        outfile: join(directory, `${entry}.mjs`),
        plugins: [stubSdk as never],
      }),
    ),
  );
  const pluginUrl = pathToFileURL(join(directory, "plugin.mjs")).href;
  const actionsUrl = pathToFileURL(join(directory, "actions.mjs")).href;
  const run = async (script: string, marker: string) => {
    const runDirectory = await mkdtemp(join(tmpdir(), `codex-deck-failure-${marker}-`));
    try {
      const file = join(runDirectory, `${marker}.mjs`);
      await writeFile(file, script);
      const result = await promisify(execFile)(process.execPath, [file], {
        cwd: runDirectory,
        env: { ...process.env, HOME: runDirectory, LOCALAPPDATA: runDirectory },
        timeout: 8_000,
      });
      assert.match(result.stdout, new RegExp(marker));
      return result;
    } finally {
      await rm(runDirectory, { recursive: true, force: true });
    }
  };
  await awaitAllSettled([
    run(
      `
    import assert from "node:assert/strict";
    const failures = [];
    process.on("unhandledRejection", (error) => failures.push(String(error)));
    await import(${JSON.stringify(pluginUrl)});
    const events = globalThis.__sdkEvents;
    const settled = () =>
      events.some(([kind, message]) => kind === "error" && /Stream Deck connection failed/.test(message)) &&
      events.some(([kind]) => kind === "get-global-settings");
    for (let attempt = 0; attempt < 500 && !settled(); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(events.some(([kind]) => kind === "get-global-settings"), "controller startup reads its settings");
    const kinds = events.map(([kind]) => kind);
    const connect = kinds.indexOf("connect");
    const lastRegistration = kinds.lastIndexOf("register-action");
    const startup = kinds.findIndex((kind) => kind === "title-listener" || kind === "get-global-settings");
    assert.ok(connect > lastRegistration && lastRegistration >= 0, "actions register before connect");
    assert.ok(startup > connect, "controller startup continues after connect rejects");
    assert.ok(events.some(([kind, message]) => kind === "error" && /Stream Deck connection failed/.test(message)));
    assert.doesNotMatch(JSON.stringify(events), /STUB_CONNECT_SECRET/);
    assert.deepEqual(failures, []);
    process.stdout.write("PLUGIN_CONNECT_CONTAINED\\n");
    process.exit(0);
    `,
      "PLUGIN_CONNECT_CONTAINED",
    ),
    run(
      `
    import assert from "node:assert/strict";
    const failures = [];
    process.on("unhandledRejection", (error) => failures.push(String(error)));
    const { Agent1, NewTask, HostToggle, ReasoningUp } = await import(${JSON.stringify(actionsUrl)});
    const events = globalThis.__sdkEvents;
    let alerts = 0;
    let rejectAlert = true;
    const action = {
      id: "key",
      showAlert: async () => {
        alerts++;
        if (rejectAlert) throw new Error("ALERT_FAILURE_SECRET");
      },
    };
    const event = { action };
    const controller = {
      sendAgent: async () => { throw new Error("COMMAND_FAILURE"); },
      createTask: async () => { throw new Error("COMMAND_FAILURE"); },
      toggleTargetHost: async () => { throw new Error("COMMAND_FAILURE"); },
      adjustReasoning: async () => { throw new Error("COMMAND_FAILURE"); },
      registerFixedAction: () => {},
      unregisterFixedAction: () => {},
      onStop: () => () => {},
    };
    const direct = [new Agent1(controller), new NewTask(controller), new HostToggle(controller)];
    for (const handler of direct) await handler.onKeyDown(event);
    assert.equal(alerts, 3, "failed alerts are still requested once per direct failure");
    await direct[0].onKeyDown(event);
    const first = new ReasoningUp(controller);
    await first.onKeyDown(event);
    assert.equal(alerts, 5, "the direct hold failure alerts once and schedules no repeat");
    rejectAlert = false;
    const commandOnly = new ReasoningUp(controller);
    await commandOnly.onKeyDown({ action: { ...action, id: "command-direct" } });
    assert.equal(alerts, 6);

    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, delay, ...rest) =>
      realSetTimeout(callback, typeof delay === "number" && delay >= 100 ? 20 : delay, ...rest);
    for (const alertFailure of [false, true]) {
      let calls = 0;
      const timed = new ReasoningUp({
        ...controller,
        adjustReasoning: async () => {
          calls++;
          if (calls === 2) throw new Error("REPEAT_COMMAND_FAILURE");
        },
      });
      const id = alertFailure ? "alert-hold" : "command-hold";
      rejectAlert = alertFailure;
      await timed.onKeyDown({ action: { ...action, id } });
      for (let attempt = 0; attempt < 50 && calls < 2; attempt++) {
        await new Promise((resolve) => realSetTimeout(resolve, 10));
      }
      assert.equal(calls, 2, "the first timed repeat runs and fails once");
      await new Promise((resolve) => realSetTimeout(resolve, 100));
      assert.equal(calls, 2, "no repeat is scheduled after the first timed failure");
    }
    assert.equal(alerts, 8);
    assert.ok(events.some(([kind, message]) => kind === "error" && /Agent key 1 failed/.test(message)));
    assert.ok(events.some(([kind, message]) => kind === "error" && /New task failed/.test(message)));
    assert.ok(events.some(([kind, message]) => kind === "error" && /Host toggle failed/.test(message)));
    assert.ok(events.some(([kind, message]) => kind === "error" && /Reasoning increase failed/.test(message)));
    assert.ok(events.filter(([kind, message]) => kind === "error" && /alert delivery failed/.test(message)).length >= 6);
    assert.deepEqual(failures, []);
    process.stdout.write("ACTIONS_FAILURES_CONTAINED\\n");
    process.exit(0);
    `,
      "ACTIONS_FAILURES_CONTAINED",
    ),
  ]);
});

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

test("release plugin bundle drops unused @elgato/utils option schemas and zod", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-deck-bundle-zod-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const outfile = join(directory, "plugin.mjs");
  const result = await build({
    ...buildOptions("plugin", true),
    entryPoints: [join(repositoryRoot, "src/plugin.ts")],
    outfile,
    metafile: true,
  });
  const inputs = Object.values(result.metafile!.outputs).flatMap((output) => Object.keys(output.inputs));
  assert.ok(
    inputs.some((path) => /@elgato\/utils\/dist\/lazy\.js$/.test(path)),
    "used @elgato/utils modules must stay in the bundle",
  );
  assert.ok(!inputs.some((path) => /(?:^|\/)node_modules\/zod\//.test(path)), "unused zod inputs must be dropped");
  assert.ok(
    !inputs.some((path) => /@elgato\/utils\/dist\/lists\/option(?:-group)?\.js$/.test(path)),
    "unused option schema inputs must be dropped",
  );
  const javascript = await readFile(outfile, "utf8");
  assert.doesNotMatch(javascript, /zod/iu);
  assert.ok(!javascript.includes("option-group"));
  const map = JSON.parse(await readFile(`${outfile}.map`, "utf8")) as { sources: string[] };
  assert.ok(map.sources.some((path) => /@elgato\/utils\/dist\/lazy\.js$/.test(path)));
  assert.ok(!map.sources.some((path) => /(?:^|\/)zod\//.test(path)));
  assert.ok(!map.sources.some((path) => /lists\/option(?:-group)?\.js$/.test(path)));
});

test("release plugin bundle retains @elgato/utils option schemas when imported", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-deck-bundle-option-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const outfile = join(directory, "option.mjs");
  const result = await build({
    ...buildOptions("plugin", true),
    stdin: {
      contents:
        'import { Option } from "@elgato/utils";\nexport const parsed = Option.parse({ type: "option", label: "Label", value: "value" });\n',
      loader: "ts",
      resolveDir: repositoryRoot,
    },
    outfile,
    metafile: true,
  });
  const inputs = Object.values(result.metafile!.outputs).flatMap((output) => Object.keys(output.inputs));
  assert.ok(inputs.some((path) => /@elgato\/utils\/dist\/lists\/option\.js$/.test(path)));
  assert.ok(inputs.some((path) => /(?:^|\/)node_modules\/zod\//.test(path)));
  const { parsed } = (await import(pathToFileURL(outfile).href)) as {
    parsed: { type: string; label: string; value: string };
  };
  assert.deepEqual(parsed, { type: "option", label: "Label", value: "value" });
});

const stubSdkSource = `
const probe = { registrations: [] };
globalThis.__codexDeckSdkProbe = probe;
const streamDeck = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  settings: {
    onDidReceiveGlobalSettings() {},
    getGlobalSettings() {
      return new Promise(() => {});
    },
  },
  actions: {
    registerAction(action) {
      probe.registrations.push(action?.manifestId);
    },
    onTitleParametersDidChange() {
      return { dispose() {} };
    },
  },
  connect() {
    return Promise.resolve();
  },
};
export default streamDeck;
export function action(definition) {
  const manifestId = definition.UUID;
  return function (target) {
    return class extends target {
      manifestId = manifestId;
    };
  };
}
export class SingletonAction {}
`;

const stubSdkPlugin: Plugin = {
  name: "codex-deck-stub-sdk",
  setup(builder) {
    builder.onResolve({ filter: /^@elgato\/streamdeck$/ }, () => ({
      path: "@elgato/streamdeck",
      namespace: "codex-deck-stub-sdk",
    }));
    builder.onLoad({ filter: /.*/, namespace: "codex-deck-stub-sdk" }, () => ({
      contents: stubSdkSource,
      loader: "js",
    }));
  },
};

type ManifestLike = { Actions?: Array<{ UUID?: unknown }> };

async function capturePluginRegistrations(entryRoot: string, outfile: string): Promise<Array<string | undefined>> {
  await build({
    ...buildOptions("plugin", true),
    entryPoints: [join(entryRoot, "src/plugin.ts")],
    outfile,
    nodePaths: [fileURLToPath(new URL("../node_modules", import.meta.url))],
    plugins: [stubSdkPlugin],
  });
  const directory = dirname(outfile);
  const script = `
    await import(${JSON.stringify(pathToFileURL(outfile).href)});
    const probe = globalThis.__codexDeckSdkProbe;
    if (!Array.isArray(probe?.registrations)) throw new Error("plugin must register actions through the stub SDK");
    process.stdout.write(JSON.stringify(probe.registrations));
    process.exit(0);
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
    cwd: directory,
    env: { ...process.env, HOME: directory, LOCALAPPDATA: directory },
    timeout: 8_000,
  });
  const registrations: unknown = JSON.parse(stdout);
  assert.ok(Array.isArray(registrations), "plugin must register actions through the stub SDK");
  return registrations as Array<string | undefined>;
}

function duplicateValues(values: string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    else seen.add(value);
  }
  return [...repeated];
}

async function verifyPluginManifest(entryRoot: string, outfile: string): Promise<void> {
  const manifest = JSON.parse(await readFile(join(entryRoot, "static/manifest.json"), "utf8")) as ManifestLike;
  assert.ok(Array.isArray(manifest.Actions) && manifest.Actions.length > 0, "manifest must define actions");
  const manifestIds = manifest.Actions.map((action) => action.UUID);
  assert.ok(
    manifestIds.every((id) => typeof id === "string" && id.length > 0),
    "every manifest action must have a non-empty UUID",
  );
  const manifestActions = manifestIds as string[];
  const registered = await capturePluginRegistrations(entryRoot, outfile);
  assert.ok(
    registered.length > 0 && registered.every((id) => typeof id === "string" && id.length > 0),
    "every registered action must carry a non-empty manifest UUID",
  );
  const actualIds = registered as string[];
  const repeatedManifest = duplicateValues(manifestActions);
  assert.ok(repeatedManifest.length === 0, `manifest action UUIDs must be unique: ${repeatedManifest.join(", ")}`);
  const repeatedActual = duplicateValues(actualIds);
  assert.ok(repeatedActual.length === 0, `registered action UUIDs must be unique: ${repeatedActual.join(", ")}`);
  const registeredSet = new Set(actualIds);
  const manifestSet = new Set(manifestActions);
  const missing = manifestActions.filter((id) => !registeredSet.has(id));
  assert.ok(missing.length === 0, `manifest actions missing registrations: ${missing.join(", ")}`);
  const extra = actualIds.filter((id) => !manifestSet.has(id));
  assert.ok(extra.length === 0, `registered actions missing from manifest: ${extra.join(", ")}`);
  assert.ok(
    manifestSet.has("com.xonika9.codex-deck.rate-limit-reset"),
    "the legacy read-only counter must remain in the manifest",
  );
  assert.ok(
    registeredSet.has("com.xonika9.codex-deck.rate-limit-reset"),
    "the legacy read-only counter must remain registered",
  );
}

test("bundled plugin registers every manifest action UUID exactly once", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-deck-plugin-manifest-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await verifyPluginManifest(repositoryRoot, join(directory, "plugin.mjs"));
});

test("bundled plugin exits by itself after its parent process disappears", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-deck-orphan-"));
  // The orphan reports its exit while still alive, and Windows cannot remove the working directory of a live process.
  context.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await build({
    ...buildOptions("plugin", true),
    entryPoints: [join(repositoryRoot, "src/plugin.ts")],
    outfile: join(directory, "plugin.mjs"),
    plugins: [stubSdkPlugin],
  });
  await writeFile(
    join(directory, "child.mjs"),
    `
    import { writeFileSync } from "node:fs";
    // Deliver the multi-second parent check sooner.
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = (callback, delay, ...rest) =>
      realSetInterval(callback, delay >= 1_000 ? 50 : delay, ...rest);
    process.on("exit", (code) => writeFileSync("exited", String(code)));
    setTimeout(() => process.exit(9), 6_000);
    await import("./plugin.mjs");
    setTimeout(() => writeFileSync("ready", ""), 200);
    `,
  );
  await writeFile(
    join(directory, "parent.mjs"),
    `
    import { spawn } from "node:child_process";
    import { existsSync } from "node:fs";
    spawn(process.execPath, ["child.mjs"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    while (!existsSync("ready") && !existsSync("exited")) await new Promise((resolve) => setTimeout(resolve, 10));
    process.exit(existsSync("exited") ? 1 : 0);
    `,
  );
  await promisify(execFile)(process.execPath, ["parent.mjs"], {
    cwd: directory,
    env: { ...process.env, HOME: directory, LOCALAPPDATA: directory },
    timeout: 8_000,
  });
  let exitCode = "";
  for (let attempt = 0; attempt < 800 && !exitCode; attempt++) {
    exitCode = await readFile(join(directory, "exited"), "utf8").catch(() => "");
    if (!exitCode) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(exitCode, "0", "the orphan stops cleanly; 9 marks the fixture deadline");
});

test("plugin action verification rejects missing registrations and duplicate UUIDs", async () => {
  const scenarios = [
    {
      name: "missing-registration",
      file: "src/plugin.ts",
      mutate: (source: string) => source.replace("  new KeycapSkills(controller),\n", ""),
      message: /manifest actions missing registrations: com\.xonika9\.codex-deck\.keycap-skills/,
    },
    {
      name: "duplicate-registration",
      file: "src/plugin.ts",
      mutate: (source: string) =>
        source.replace(
          "  new KeycapSkills(controller),\n]",
          "  new KeycapSkills(controller),\n  new KeycapSkills(controller),\n]",
        ),
      message: /registered action UUIDs must be unique: com\.xonika9\.codex-deck\.keycap-skills/,
    },
    {
      name: "duplicate-manifest",
      file: "static/manifest.json",
      mutate: (source: string) => {
        const manifest = JSON.parse(source) as { Actions: Array<{ UUID: string }> };
        const first = manifest.Actions[0];
        if (!first) throw new Error("fixture manifest has no actions");
        manifest.Actions.push(first);
        return JSON.stringify(manifest, null, 2);
      },
      message: /manifest action UUIDs must be unique: com\.xonika9\.codex-deck\.agent-1/,
    },
  ];
  await awaitAllSettled(
    scenarios.map(async (scenario) => {
      const root = await mkdtemp(join(tmpdir(), `codex-deck-${scenario.name}-`));
      try {
        await cp(join(repositoryRoot, "src"), join(root, "src"), { recursive: true });
        await cp(join(repositoryRoot, "static"), join(root, "static"), { recursive: true });
        await cp(join(repositoryRoot, "package.json"), join(root, "package.json"));
        const path = join(root, scenario.file);
        const original = await readFile(path, "utf8");
        const mutated = scenario.mutate(original);
        assert.notEqual(mutated, original, `${scenario.name} mutation must change the fixture`);
        await writeFile(path, mutated);
        await assert.rejects(verifyPluginManifest(root, join(root, "plugin.mjs")), scenario.message);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }),
  );
});

test("ESM launcher verifies the runtime over loopback HTTP and WebSocket CDP", async (context) => {
  let port = 0;
  const server = createServer((request, response) => {
    assert.equal(request.url, "/json/list");
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify([
        { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/main` },
      ]),
    );
  });
  const sockets = new WebSocketServer({ server });
  context.after(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => sockets.close((error) => (error ? reject(error) : resolve())));
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  port = address.port;
  const receipt = { ready: true, nativeEventBus: true, hidHandlers: 1, joystickHandlers: 1 };
  let evaluations = 0;
  let closed: Promise<unknown> | undefined;
  sockets.on("connection", (socket, request) => {
    assert.equal(request.url, "/devtools/page/main");
    closed = once(socket, "close");
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        params: { expression: string; awaitPromise: boolean; returnByValue: boolean };
      };
      assert.equal(message.method, "Runtime.evaluate");
      assert.equal(message.params.awaitPromise, true);
      assert.equal(message.params.returnByValue, true);
      assert.ok(message.params.expression.length > 0);
      evaluations += 1;
      // Notifications and unrelated responses must not complete the pending request.
      socket.send(JSON.stringify({ method: "Runtime.consoleAPICalled", params: {} }));
      socket.send(JSON.stringify({ id: message.id + 100, result: { result: { value: { ready: false } } } }));
      socket.send(JSON.stringify({ id: message.id, result: { result: { value: receipt } } }));
    });
  });
  assert.deepEqual(await bundledVerifyMicroRuntime(port, 2_000), receipt);
  assert.equal(evaluations, 1);
  assert.ok(closed);
  await closed;
});

for (const failure of ["http", "handshake", "pending", "close"] as const) {
  test(`launcher bounds ${failure} failure and can reconnect`, async (context) => {
    let port = 0;
    let broken = true;
    const server = createServer((_request, response) => {
      if (broken && failure === "http") return;
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify([
          { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/main` },
        ]),
      );
    });
    const peers = new Set<import("node:stream").Duplex>();
    server.on("connection", (socket) => {
      peers.add(socket);
      socket.once("close", () => peers.delete(socket));
    });
    const sockets = new WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket, head) => {
      if (broken && failure === "handshake") return;
      sockets.handleUpgrade(request, socket, head, (client) => sockets.emit("connection", client));
    });
    sockets.on("connection", (socket) =>
      socket.on("message", (raw) => {
        if (broken) {
          if (failure === "close") socket.close();
          return;
        }
        const { id } = JSON.parse(String(raw));
        socket.send(JSON.stringify({ id, result: { result: { value: { ready: true } } } }));
      }),
    );
    context.after(async () => {
      for (const socket of sockets.clients) socket.terminate();
      for (const peer of peers) peer.destroy();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as import("node:net").AddressInfo).port;
    let guard: NodeJS.Timeout | undefined;
    try {
      await assert.rejects(
        Promise.race([
          bundledVerifyMicroRuntime(port, 120),
          new Promise((_, reject) => {
            guard = setTimeout(() => reject(new Error("TEST_GUARD_EXPIRED")), 500);
          }),
        ]),
        (error) => error instanceof Error && !error.message.includes("TEST_GUARD_EXPIRED"),
      );
    } finally {
      clearTimeout(guard);
    }
    broken = false;
    assert.deepEqual(await bundledVerifyMicroRuntime(port, 1_000), { ready: true });
  });
}

test("native bridge releases an unowned handshake attempt before retry", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-handshake-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let port = 0;
  let upgrades = 0;
  let closures = 0;
  const peers = new Set<import("node:stream").Duplex>();
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      request.url === "/json/version"
        ? "{}"
        : JSON.stringify([
            { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/main` },
          ]),
    );
  });
  server.on("upgrade", (_request, socket) => {
    upgrades++;
    socket.resume();
    socket.once("end", () => socket.end());
    peers.add(socket);
    socket.once("close", () => {
      closures++;
      peers.delete(socket);
    });
    if (upgrades === 3) socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
  });
  context.after(async () => {
    for (const peer of peers) peer.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as import("node:net").AddressInfo).port;
  const stateRoot = agentDeckStateRoot(process.platform, directory, directory);
  await mkdir(stateRoot, { recursive: true });
  await writeFile(join(stateRoot, "codex-micro-bridge.json"), JSON.stringify({ port }));
  const script = join(directory, "handshake.mjs");
  await writeFile(
    script,
    `
    import assert from "node:assert/strict";
    // The bridge bounds an unowned handshake attempt with a multi-second wall-clock
    // timer. Deliver long safety timers sooner so the cancel-and-retry path still
    // runs through the same timer without waiting the full bound.
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, delay, ...rest) =>
      realSetTimeout(callback, typeof delay === "number" && delay >= 1_000 ? 250 : delay, ...rest);
    const { CodexMicroRendererBridge } = await import(${JSON.stringify(new URL("../src/codex/index.ts", import.meta.url).href)});
    const bridge = new CodexMicroRendererBridge(() => {});
    try {
      await assert.rejects(bridge.refresh(), /Zeitüberschreitung/);
      bridge.close();
      await assert.rejects(bridge.refresh(), /Zeitüberschreitung/);
      await assert.rejects(bridge.refresh(), /Unexpected server response/);
      process.stdout.write("NATIVE_HANDSHAKE_SUCCESS\\n");
    } catch (error) { console.error(error); process.exitCode = 1; }
    finally { bridge.close(); }
  `,
  );
  const result = await promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), script], {
    cwd: directory,
    env: { ...process.env, HOME: directory, LOCALAPPDATA: directory },
    timeout: 8_000,
  });
  assert.match(result.stdout, /NATIVE_HANDSHAKE_SUCCESS/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(upgrades, 3);
  assert.equal(closures, 3, "timeout and error attempts must close at their owner boundary");
});

test("launcher relinquishes its process handle after a deadline with a peer that ignores close", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-cdp-close-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let port = 0;
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify([
        { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/main` },
      ]),
    );
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket) =>
    socket.once("message", () => {
      (socket as unknown as { _socket: import("node:net").Socket })._socket.pause();
    }),
  );
  context.after(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as import("node:net").AddressInfo).port;
  const script = join(directory, "close.mjs");
  await writeFile(
    script,
    `
    import assert from "node:assert/strict";
    import { verifyMicroRuntime } from ${JSON.stringify(pathToFileURL(join(launcherDirectory, "runtime.mjs")).href)};
    await assert.rejects(verifyMicroRuntime(${port}, 120), /Timed out/);
    process.stdout.write("CDP_DEADLINE_RELEASED\\n");
  `,
  );
  const result = await promisify(execFile)(process.execPath, [script], {
    cwd: directory,
    timeout: 2_000,
  });
  assert.match(result.stdout, /CDP_DEADLINE_RELEASED/);
});

test("launcher CDP client ignores malformed envelopes and nonnumeric request IDs", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-cdp-envelope-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let port = 0;
  let requests = 0;
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify([
        { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/main` },
      ]),
    );
  });
  const sockets = new WebSocketServer({ server });
  const receipt = { ready: true, nativeEventBus: true, hidHandlers: 1, joystickHandlers: 1 };
  sockets.on("connection", (socket) =>
    socket.on("message", (raw) => {
      requests++;
      const { id } = JSON.parse(String(raw)) as { id: number };
      socket.send("null");
      socket.send(JSON.stringify({ method: "Runtime.consoleAPICalled", params: {} }));
      socket.send(JSON.stringify({ id: String(id), result: { result: { value: { ready: false } } } }));
      socket.send(JSON.stringify({ id, result: { result: { value: receipt } } }));
    }),
  );
  context.after(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as import("node:net").AddressInfo).port;
  const script = join(directory, "envelope.mjs");
  await writeFile(
    script,
    `
    import assert from "node:assert/strict";
    import { verifyMicroRuntime } from ${JSON.stringify(pathToFileURL(join(launcherDirectory, "runtime.mjs")).href)};
    const receipt = ${JSON.stringify(receipt)};
    const result = await verifyMicroRuntime(${port}, 2_000);
    assert.deepEqual(result, receipt);
    process.stdout.write("CDP_ENVELOPE_SUCCESS\\n");
  `,
  );
  const result = await promisify(execFile)(process.execPath, [script], {
    cwd: directory,
    timeout: 3_000,
  });
  assert.match(result.stdout, /CDP_ENVELOPE_SUCCESS/);
  assert.equal(requests, 1);
});

test("bundled runtime override bounds discovery JSON and recovers after oversized replies", async () => {
  const sizedTargets = (serverPort: number, size: number) => {
    const base = JSON.stringify([
      {
        type: "page",
        url: "app://-/index.html",
        webSocketDebuggerUrl: `ws://127.0.0.1:${serverPort}/main`,
        padding: "",
      },
    ]);
    const overhead = Buffer.byteLength(base);
    return base.replace('"padding":""', `"padding":"${"x".repeat(size - overhead)}"`);
  };
  const startDiscoveryServer = async (
    initialMode: "small" | "exact" | "advertised" | "chunked-overflow",
    run: (
      port: number,
      state: { mode: "small" | "exact" | "advertised" | "chunked-overflow"; readonly upgrades: number },
    ) => Promise<void>,
  ) => {
    let port = 0;
    let upgrades = 0;
    const state = {
      mode: initialMode,
      get upgrades() {
        return upgrades;
      },
    };
    const responses = new Set<import("node:http").ServerResponse>();
    const server = createServer((_request, response) => {
      responses.add(response);
      response.once("close", () => responses.delete(response));
      if (state.mode === "small") {
        response.setHeader("Content-Type", "application/json");
        response.end(
          JSON.stringify([
            { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/main` },
          ]),
        );
      } else if (state.mode === "exact") {
        const body = sizedTargets(port, 1024 * 1024);
        response.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
        });
        response.end(body);
      } else if (state.mode === "advertised") {
        const body = sizedTargets(port, 1024 * 1024 + 1);
        response.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
        });
        response.end(body);
      } else {
        const body = sizedTargets(port, 1024 * 1024 + 1);
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write(body.slice(0, 512 * 1024));
        response.end(body.slice(512 * 1024));
      }
    });
    const sockets = new WebSocketServer({ server });
    sockets.on("connection", (socket) => {
      upgrades++;
      socket.on("message", (raw) => {
        const { id } = JSON.parse(String(raw)) as { id: number };
        socket.send(JSON.stringify({ id, result: { result: { value: { ready: true } } } }));
      });
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      port = (server.address() as import("node:net").AddressInfo).port;
      await run(port, state);
    } finally {
      for (const response of responses) response.destroy();
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };

  await awaitAllSettled([
    startDiscoveryServer("small", async (port, state) => {
      assert.deepEqual(await bundledVerifyMicroRuntime(port, 2_000), { ready: true });
      assert.equal(state.upgrades, 1);

      state.mode = "exact";
      assert.deepEqual(await bundledVerifyMicroRuntime(port, 2_000), { ready: true });
      assert.equal(state.upgrades, 2);

      state.mode = "advertised";
      await assert.rejects(bundledVerifyMicroRuntime(port, 150), /Timed out waiting for the Codex renderer/);
      assert.equal(state.upgrades, 2, "an oversized advertised reply must not open a socket");

      state.mode = "small";
      assert.deepEqual(await bundledVerifyMicroRuntime(port, 2_000), { ready: true });
      assert.equal(state.upgrades, 3, "a subsequent small reply must work");
    }),
    startDiscoveryServer("chunked-overflow", async (port, state) => {
      await assert.rejects(bundledVerifyMicroRuntime(port, 150), /Timed out waiting for the Codex renderer/);
      assert.equal(state.upgrades, 0, "a chunked overflow must not open a socket");

      state.mode = "small";
      assert.deepEqual(await bundledVerifyMicroRuntime(port, 2_000), { ready: true });
      assert.equal(state.upgrades, 1, "a subsequent small reply must work");
    }),
  ]);
});
