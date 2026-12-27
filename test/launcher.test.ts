import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { execFile } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  applyRuntimeOverride,
  buildRuntimeOverrideExpression,
  buildRuntimeVerificationExpression,
  selectRuntimeTarget,
} from "#codex";

const execFileAsync = promisify(execFile);

test("launcher rejects an unsafe feature-gate expression", () => {
  assert.throws(() => buildRuntimeOverrideExpression("1);alert(1)//"), /digits only/);
});

test("runtime override targets the main renderer instead of macOS avatar surfaces", () => {
  const target = selectRuntimeTarget([
    { type: "page", url: "app://-/index.html?initialRoute=%2Favatar-overlay", webSocketDebuggerUrl: "ws://route" },
    {
      type: "page",
      url: "app://-/avatar-overlay-composition-surface.html?surfaceId=mascot-badge",
      webSocketDebuggerUrl: "ws://mascot",
    },
    { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://main" },
  ]);

  assert.equal(target?.webSocketDebuggerUrl, "ws://main");
});

type WindowsScriptName = "Start-AgentDeck.ps1" | "Watch-AgentDeck.ps1";

// Windows PowerShell is not executable on the macOS test host; this source contract
// keeps every CDP health probe on its original loopback endpoint with safe port guards.
function assertWindowsCdpProbeContract(scripts: Record<WindowsScriptName, string>) {
  const expectedCalls: Record<WindowsScriptName, number> = { "Start-AgentDeck.ps1": 1, "Watch-AgentDeck.ps1": 2 };
  let total = 0;
  for (const name of ["Start-AgentDeck.ps1", "Watch-AgentDeck.ps1"] as const) {
    const source = scripts[name];
    const requests = [...source.matchAll(/Invoke-WebRequest[^\r\n]*\/json\/version[^\r\n]*/g)];
    assert.equal(requests.length, expectedCalls[name], `${name} enumerates every CDP version probe`);
    total += requests.length;
    for (const request of requests) {
      const call = request[0];
      const portVar = call.match(/-Uri "http:\/\/127\.0\.0\.1:\$(candidate|port)\/json\/version"/)?.[1];
      assert.ok(portVar, `${name} probes only its original loopback endpoint: ${call}`);
      assert.match(call, /-UseBasicParsing\b/, `${name} keeps -UseBasicParsing`);
      assert.match(call, /-TimeoutSec 1\b/, `${name} keeps its one-second probe timeout`);
      assert.match(call, /-MaximumRedirection 0\b/, `${name} requires zero redirects`);

      const functionStart = source.lastIndexOf("function ", request.index);
      assert.notEqual(functionStart, -1, `${name} keeps the probe inside its function`);
      const body = source.slice(functionStart, request.index);
      const parse = body.match(new RegExp(`\\[int\\]::TryParse\\([^\\r\\n]*\\[ref\\]\\$${portVar}\\)`));
      assert.ok(parse, `${name} parses $${portVar} without conversion overflow before probing`);
      const lowerGuard = body.match(new RegExp(`\\$${portVar}\\s+-(?:lt\\s+1|le\\s+0|ge\\s+1|gt\\s+0)\\b`));
      const upperGuard = body.match(
        new RegExp(`\\$${portVar}\\s+-(?:gt\\s+65535|ge\\s+65536|le\\s+65535|lt\\s+65536)\\b`),
      );
      assert.ok(lowerGuard && upperGuard, `${name} rejects out-of-range $${portVar} before probing`);
      assert.ok(
        (parse.index ?? -1) < (lowerGuard.index ?? -1) && (parse.index ?? -1) < (upperGuard.index ?? -1),
        `${name} checks the range only after parsing $${portVar} safely`,
      );
    }
  }
  assert.equal(total, 3, "the Windows scripts keep exactly three CDP version probes");
}

// Recovery decisions themselves are exercised by the Windows PowerShell self-test below.
test("Windows startup shortcut, watcher, and Codex package keep their cross-script contracts", async () => {
  const [watcher, launcher] = await Promise.all([
    readFile(new URL("../launcher/Watch-AgentDeck.ps1", import.meta.url), "utf8"),
    readFile(new URL("../launcher/Start-AgentDeck.ps1", import.meta.url), "utf8"),
  ]);
  assertWindowsCdpProbeContract({ "Start-AgentDeck.ps1": launcher, "Watch-AgentDeck.ps1": watcher });
  // Older installed watchers hold the same mutex, so a renamed mutex would run duplicate watchers.
  assert.match(watcher, /Local\\CodexDeckBridgeWatcher/);
  assert.match(launcher, /Local\\CodexDeckBridgeWatcher/);
  assert.match(watcher, /Get-AppxPackage -Name 'OpenAI\.Codex'/);
  assert.match(watcher, /\[switch\]\$RecoverExistingSession/);
  assert.match(launcher, /-File `"\$watcherPath`" -RecoverExistingSession/);
  assert.match(launcher, /Join-Path \$env:LOCALAPPDATA 'AgentDeck'/);
  assert.match(launcher, /Join-Path \(Get-AgentDeckStateRoot\) 'launcher'/);
  // The self-test covers the recovery decision, not the loop: only that guarded branch may restart Codex.
  assert.equal(watcher.match(/Invoke-AgentDeckLauncher -ForceRestart/g)?.length, 1);
  assert.match(
    watcher,
    /-and \$mayRecover\) \{\s*\$nextRecoveryAt = \[DateTimeOffset\]::UtcNow\.AddMinutes\(10\)[\s\S]{0,300}Invoke-AgentDeckLauncher -ForceRestart/,
    "the recovery restart is guarded and starts the global cooldown",
  );

  // Mutate one probe or guard at a time in fixture copies; each change must fail the contract.
  const root = await mkdtemp(join(tmpdir(), "codex-probe-contract-"));
  try {
    const paths: Record<WindowsScriptName, string> = {
      "Start-AgentDeck.ps1": join(root, "Start-AgentDeck.ps1"),
      "Watch-AgentDeck.ps1": join(root, "Watch-AgentDeck.ps1"),
    };
    await cp(new URL("../launcher/Start-AgentDeck.ps1", import.meta.url), paths["Start-AgentDeck.ps1"]);
    await cp(new URL("../launcher/Watch-AgentDeck.ps1", import.meta.url), paths["Watch-AgentDeck.ps1"]);
    // Normalize the fixture copies so mutations match regardless of repository line endings.
    for (const file of ["Start-AgentDeck.ps1", "Watch-AgentDeck.ps1"] as const) {
      const source = await readFile(paths[file], "utf8");
      await writeFile(paths[file], source.replaceAll("\r\n", "\n"));
    }
    const originals: Record<WindowsScriptName, string> = {
      "Start-AgentDeck.ps1": await readFile(paths["Start-AgentDeck.ps1"], "utf8"),
      "Watch-AgentDeck.ps1": await readFile(paths["Watch-AgentDeck.ps1"], "utf8"),
    };
    const mutate = (file: WindowsScriptName, from: string, to: string) => {
      const source = originals[file];
      const next = source.replace(from, to);
      assert.notEqual(next, source, `fixture mutation must change ${file}`);
      return { ...originals, [file]: next };
    };
    const candidateGuards = (indent: string, useTryParse: boolean) =>
      `${
        useTryParse
          ? `${indent}$candidate = 0\n${indent}if (-not [int]::TryParse($Matches[1], [ref]$candidate)) { continue }`
          : `${indent}$candidate = [int]$Matches[1]`
      }\n${indent}if ($candidate -lt 1 -or $candidate -gt 65535) { continue }`;
    const mutations = [
      {
        name: "launcher candidate probe follows redirects",
        scripts: mutate(
          "Start-AgentDeck.ps1",
          '-Uri "http://127.0.0.1:$candidate/json/version" -TimeoutSec 1 -MaximumRedirection 0',
          '-Uri "http://127.0.0.1:$candidate/json/version" -TimeoutSec 1',
        ),
      },
      {
        name: "watcher candidate probe follows redirects",
        scripts: mutate(
          "Watch-AgentDeck.ps1",
          '-Uri "http://127.0.0.1:$candidate/json/version" -TimeoutSec 1 -MaximumRedirection 0',
          '-Uri "http://127.0.0.1:$candidate/json/version" -TimeoutSec 1',
        ),
      },
      {
        name: "watcher stale-port probe follows redirects",
        scripts: mutate(
          "Watch-AgentDeck.ps1",
          '-Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 1 -MaximumRedirection 0',
          '-Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 1',
        ),
      },
      {
        name: "launcher candidate range guard removed",
        scripts: mutate(
          "Start-AgentDeck.ps1",
          "      if ($candidate -lt 1 -or $candidate -gt 65535) { continue }\n",
          "",
        ),
      },
      {
        name: "watcher candidate range guard removed",
        scripts: mutate(
          "Watch-AgentDeck.ps1",
          "      if ($candidate -lt 1 -or $candidate -gt 65535) { continue }\n",
          "",
        ),
      },
      {
        name: "watcher stale-port range guard removed",
        scripts: mutate(
          "Watch-AgentDeck.ps1",
          "[int]::TryParse([string]$state.port, [ref]$port) -and $port -ge 1 -and $port -le 65535",
          "[int]::TryParse([string]$state.port, [ref]$port)",
        ),
      },
      {
        name: "launcher candidate overflows an unchecked cast",
        scripts: mutate("Start-AgentDeck.ps1", candidateGuards("      ", true), candidateGuards("      ", false)),
      },
      {
        name: "watcher candidate overflows an unchecked cast",
        scripts: mutate("Watch-AgentDeck.ps1", candidateGuards("      ", true), candidateGuards("      ", false)),
      },
      {
        name: "watcher stale-port overflows an unchecked cast",
        scripts: mutate(
          "Watch-AgentDeck.ps1",
          "    $port = 0\n    if ([int]::TryParse([string]$state.port, [ref]$port) -and $port -ge 1 -and $port -le 65535) {",
          "    $port = [int]$state.port\n    if ($port -ge 1 -and $port -le 65535) {",
        ),
      },
    ];
    for (const mutation of mutations) {
      const changedFile = (Object.keys(originals) as WindowsScriptName[]).find(
        (file) => mutation.scripts[file] !== originals[file],
      );
      assert.ok(changedFile, `${mutation.name} changes exactly one fixture script`);
      await writeFile(paths[changedFile], mutation.scripts[changedFile]);
      const persisted: Record<WindowsScriptName, string> = {
        "Start-AgentDeck.ps1": await readFile(paths["Start-AgentDeck.ps1"], "utf8"),
        "Watch-AgentDeck.ps1": await readFile(paths["Watch-AgentDeck.ps1"], "utf8"),
      };
      try {
        assert.throws(() => assertWindowsCdpProbeContract(persisted), /./, mutation.name);
      } finally {
        await writeFile(paths[changedFile], originals[changedFile]);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Windows PowerShell is not executable on the macOS test host, so this source
// contract protects the loopback-only adoption rule that no local harness can run.
test("Windows CDP health checks require a loopback-bound debug address", async () => {
  const loopbackRequirement = String.raw`-notmatch '(?:^|\s)--remote-debugging-address(?:=|\s+)127\.0\.0\.1(?:\s|$)'`;
  const nonLoopbackRejection = String.raw`-match '(?:^|\s)--remote-debugging-address(?:=|\s+)(?!127\.0\.0\.1(?:\s|$))'`;
  for (const name of ["Start-AgentDeck.ps1", "Watch-AgentDeck.ps1"] as const) {
    const source = await readFile(new URL(`../launcher/${name}`, import.meta.url), "utf8");
    const functionStart = source.indexOf("function Get-HealthyDebugPort(");
    assert.notEqual(functionStart, -1, `${name} defines Get-HealthyDebugPort`);
    const body = source.slice(functionStart, source.indexOf("\n}", functionStart));
    assert.ok(body.includes(loopbackRequirement), `${name} requires --remote-debugging-address=127.0.0.1`);
    assert.ok(body.includes(nonLoopbackRejection), `${name} rejects non-loopback debug addresses`);
    assert.notEqual(body.replace(loopbackRequirement, ""), body);
    assert.notEqual(body.replace(nonLoopbackRejection, ""), body);
  }
});

test("launcher build packages ws from an allowlist, normalizes macOS scripts to LF, and links the public JPEG", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-launcher-docs-"));
  try {
    for (const name of ["docs", "launcher", "README.md", "README.ru.md", "LICENSE", "SECURITY.md", "CONTRIBUTING.md"]) {
      await cp(new URL(`../${name}`, import.meta.url), join(root, name), { recursive: true });
    }
    await mkdir(join(root, "node_modules"));
    await cp(new URL("../node_modules/ws", import.meta.url), join(root, "node_modules/ws"), { recursive: true });
    await writeFile(join(root, "node_modules/ws/index 3.js"), "// cloud conflict copy\n");
    for (const filename of ["start-agent-deck.sh", "Start Agent Deck.command"]) {
      const script = await readFile(join(root, "launcher", filename), "utf8");
      await writeFile(join(root, "launcher", filename), script.replace(/\r?\n/g, "\r\n"));
    }
    await writeFile(join(root, "launcher/runtime-override.ts"), "export {};\n");
    await writeFile(join(root, "launcher/macos/agent-deck-macos.ts"), "export {};\n");
    await execFileAsync(process.execPath, [fileURLToPath(new URL("../scripts/build-launcher.mjs", import.meta.url))], {
      cwd: root,
    });

    const windowsOutput = join(root, "release/agent-deck-launcher");
    for (const filename of [
      "Start-AgentDeck.ps1",
      "Watch-AgentDeck.ps1",
      "node_modules/ws/package.json",
      "node_modules/ws/browser.js",
      "node_modules/ws/index.js",
      "node_modules/ws/wrapper.mjs",
    ]) {
      await access(join(windowsOutput, filename));
    }
    await assert.rejects(access(join(windowsOutput, "node_modules/ws/index 3.js")), { code: "ENOENT" });

    const macOutput = join(root, "release/agent-deck-launcher-macos");
    for (const filename of ["start-agent-deck.sh", "Start Agent Deck.command"]) {
      assert.doesNotMatch(await readFile(join(macOutput, filename), "utf8"), /\r\n/);
    }

    for (const name of ["agent-deck-launcher", "agent-deck-launcher-macos"]) {
      const output = join(root, "release", name);
      for (const guide of ["README.md", "README.ru.md"]) {
        assert.match(await readFile(join(output, guide), "utf8"), /src="docs\/assets\/codex-deck-hero\.jpg"/);
      }
      assert.deepEqual(
        await readFile(join(output, "docs/assets/codex-deck-hero.jpg")),
        await readFile(new URL("../docs/assets/codex-deck-hero.jpg", import.meta.url)),
      );
      await assert.rejects(access(join(output, "docs/assets/codex-deck-hero.png")), { code: "ENOENT" });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("watcher recovery decision self-test passes in PowerShell", async (context) => {
  if (process.platform !== "win32") {
    context.skip("Windows PowerShell watcher self-test runs on Windows");
    return;
  }

  const watcherPath = fileURLToPath(new URL("../launcher/Watch-AgentDeck.ps1", import.meta.url));
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoLogo",
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    watcherPath,
    "-SelfTest",
  ]);
  assert.match(stdout, /self-test passed \(8 cases\)/i);
});

const MICRO_HANDLERS = ["codex-micro-device-state-changed", "codex-micro-hid-event", "codex-micro-joystick-event"];

/** A renderer with one Statsig client whose gates read through the installed override adapter, as Statsig does. */
function runtimeRenderer(options: {
  resources: string[];
  modules: Record<string, Record<string, unknown>>;
  settingsLink?: boolean;
}) {
  const emitted: unknown[] = [];
  const client = {
    overrideAdapter: undefined as { getGateOverride?: (gate: object) => { value?: boolean } } | undefined,
    _memoCache: { stale: true } as Record<string, unknown>,
    checkGate(name: string): boolean {
      const gate = { name, value: false };
      return Boolean((client.overrideAdapter?.getGateOverride?.(gate) ?? gate).value);
    },
    $emt: (event: unknown) => emitted.push(event),
  };
  let now = 0;
  const context = {
    Map,
    Set,
    Proxy,
    Reflect,
    Date: { now: () => (now += 1_000) },
    setTimeout: (callback: () => void) => callback(),
    __STATSIG__: { firstInstance: client },
    document: {
      querySelectorAll: () => [],
      querySelector: () => (options.settingsLink ? {} : null),
    },
    performance: { getEntriesByType: () => options.resources.map((name) => ({ name })) },
    loadModule: async (url: string) => {
      const module = options.modules[url];
      if (!module) throw new Error(`unexpected import ${url}`);
      return module;
    },
  };
  const run = async (expression: string) =>
    JSON.parse(JSON.stringify(await runInNewContext(expression.replaceAll("import(", "loadModule("), context)));
  return {
    client,
    emitted,
    activate: () => run(buildRuntimeOverrideExpression()),
    verify: () => run(buildRuntimeVerificationExpression()),
  };
}

function nativeBus(handlers: string[], events: unknown[] = []) {
  return {
    handlers: new Map(handlers.map((name) => [name, new Set([() => {}])])),
    dispatchHostMessage: (message: unknown) => events.push(message),
  };
}

test("launcher enables only the Micro gate and records detection through any persisted-signal build", async () => {
  const signals = new Map<string, unknown>();
  const persistedUrl = "app://-/assets/persisted-signal-Zq81_x.js";
  const renderer = runtimeRenderer({
    resources: [persistedUrl],
    modules: {
      [persistedUrl]: {
        p: (key: string, fallback: unknown) => (signals.has(key) ? signals.get(key) : fallback),
        b: (key: string, value: unknown) => signals.set(key, value),
      },
    },
  });

  const result = await renderer.activate();
  assert.equal(result.ready, true);
  assert.equal(result.detectionMethod, "persisted-signal");
  assert.equal(signals.get("codex-micro-has-ever-been-detected"), true);
  assert.equal(renderer.client.checkGate("3207467860"), true);
  assert.equal(renderer.client.checkGate("1234"), false, "other gates keep their real value");
  assert.deepEqual(Object.keys(renderer.client._memoCache), [], "cached gate results are cleared");
  assert.deepEqual(JSON.parse(JSON.stringify(renderer.emitted)), [{ name: "values_updated" }]);
});

test("launcher reports a changed persisted-signal API instead of guessing", async () => {
  const persistedUrl = "app://-/assets/persisted-signal-changed.js";
  const renderer = runtimeRenderer({ resources: [persistedUrl], modules: { [persistedUrl]: { p: () => true } } });
  assert.deepEqual(await renderer.activate(), { ready: false, reason: "persisted-signal-api-changed" });
});

test("launcher activates and verifies a native event bus exposed only by app-shared", async () => {
  const events: unknown[] = [];
  const renderer = runtimeRenderer({
    resources: ["app://-/assets/app-shared-fixture.js"],
    modules: { "app://-/assets/app-shared-fixture.js": { bus: nativeBus(MICRO_HANDLERS, events) } },
  });
  const activate = await renderer.activate();
  assert.equal(activate.ready, true);
  assert.equal(activate.detectionMethod, "native-device-event");
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    {
      type: "codex-micro-device-state-changed",
      state: { status: "connected", error: null, battery: { percentage: 100, isCharging: true } },
    },
  ]);
  const verify = await renderer.verify();
  assert.equal(verify.ready, true);
  assert.equal(verify.menuEnabled, true, "the activated gate enables the Micro menu");
});

test("launcher verification requires both native input handlers and an enabled Micro menu", async () => {
  const url = "app://-/assets/app-shared-fixture.js";
  const missingJoystick = runtimeRenderer({
    resources: [url],
    modules: { [url]: { bus: nativeBus(MICRO_HANDLERS.slice(0, 2)) } },
    settingsLink: true,
  });
  assert.equal((await missingJoystick.verify()).ready, false);

  const gateOff = runtimeRenderer({ resources: [url], modules: { [url]: { bus: nativeBus(MICRO_HANDLERS) } } });
  assert.deepEqual(
    { ready: (await gateOff.verify()).ready, menuEnabled: (await gateOff.verify()).menuEnabled },
    { ready: false, menuEnabled: false },
  );

  const settingsLinkOnly = runtimeRenderer({
    resources: [url],
    modules: { [url]: { bus: nativeBus(MICRO_HANDLERS) } },
    settingsLink: true,
  });
  assert.equal((await settingsLinkOnly.verify()).ready, true, "a visible Micro settings link counts as enabled");
});

test("Windows updater preserves unproven SSH and cleans only retired same-root bundle files", (context) => {
  if (process.platform !== "win32") {
    context.skip("Windows PowerShell updater fixture requires Windows");
    return;
  }
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      fileURLToPath(new URL("./windows-update-fixture.ps1", import.meta.url)),
      "-Repository",
      fileURLToPath(new URL("../", import.meta.url)),
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fixture passed/);
});

for (const scenario of ["temporary-error", "incomplete-slots", "deadline"] as const) {
  test(`launcher waits for slot readiness: ${scenario}`, async (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
    let port = 0;
    let snapshots = 0;
    const server = createServer((_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify([{ type: "page", url: "app://-/index.html", webSocketDebuggerUrl: `ws://127.0.0.1:${port}` }]),
      );
    });
    const sockets = new WebSocketServer({ server });
    sockets.on("connection", (socket) =>
      socket.on("message", (raw) => {
        const request = JSON.parse(String(raw));
        if (request.params.expression === buildRuntimeOverrideExpression()) {
          socket.send(JSON.stringify({ id: request.id, result: { result: { value: { ready: true } } } }));
          return;
        }
        snapshots++;
        if (scenario === "deadline") context.mock.timers.tick(2_000);
        if ((scenario === "temporary-error" && snapshots === 1) || scenario === "deadline") {
          socket.send(
            JSON.stringify({
              id: request.id,
              result: {
                exceptionDetails: { text: "Codex Micro slot store was not found." },
              },
            }),
          );
          return;
        }
        const slots = scenario === "incomplete-slots" && snapshots === 1 ? [] : [{}, {}, {}, {}, {}, {}];
        socket.send(JSON.stringify({ id: request.id, result: { result: { value: { slots } } } }));
      }),
    );
    context.after(async () => {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as { port: number }).port;
    if (scenario === "deadline") {
      await assert.rejects(applyRuntimeOverride(port, 2_000), /Timed out.*slot store was not found/s);
      assert.equal(snapshots, 1);
    } else {
      assert.deepEqual(await applyRuntimeOverride(port, 2_000), { ready: true, slotsReady: true, slotCount: 6 });
      assert.equal(snapshots, 2);
    }
  });
}
