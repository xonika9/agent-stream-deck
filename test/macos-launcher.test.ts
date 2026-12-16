import assert from "node:assert/strict";
import test from "node:test";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
// @ts-expect-error Build options are shared with plain ESM release scripts.
import { buildOptions } from "../scripts/build-options.mjs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  buildCodexLaunchSpec,
  buildLaunchAgentPlist,
  buildWatcherLaunchScript,
  parseDebugPort,
} from "../launcher/macos/agent-deck-macos.js";
import { readHostIdentity } from "../src/runtime/host-identity.js";

import { agentDeckStateRoot, stateRoots } from "../src/runtime/paths.js";

const execFileAsync = promisify(execFile);

test("macOS launcher uses LaunchServices and passes loopback-only CDP arguments", () => {
  const spec = buildCodexLaunchSpec({ appPath: "/Applications/Unexpected Codex Name.app" }, 43123);
  assert.equal(spec.command, "/usr/bin/open");
  assert.deepEqual(spec.args, [
    "-n",
    "-a",
    "/Applications/Unexpected Codex Name.app",
    "--args",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=43123",
  ]);
  assert.doesNotMatch(spec.args.join(" "), /0\.0\.0\.0/);
});

test("macOS launcher validates ports and parses both supported flag forms", () => {
  assert.throws(() => buildCodexLaunchSpec({ appPath: "/Applications/Codex.app" }, 0), /Invalid debugging port/);
  assert.equal(parseDebugPort("Codex --remote-debugging-port=43123"), 43123);
  assert.equal(parseDebugPort("Codex --remote-debugging-port 43124"), 43124);
  assert.equal(parseDebugPort("Codex --remote-debugging-port=70000"), null);
});

test("bridge and user icon state use the native macOS Application Support root", () => {
  assert.equal(agentDeckStateRoot("darwin", "/Users/tester"), "/Users/tester/Library/Application Support/AgentDeck");
  assert.equal(
    agentDeckStateRoot("win32", "C:\\Users\\tester", "C:\\Users\\tester\\AppData\\Local"),
    "C:\\Users\\tester\\AppData\\Local\\AgentDeck",
  );
});

test("state root keeps using the pre-rename directory until AgentDeck exists", async () => {
  const home = await mkdtemp(join(tmpdir(), "agent-deck-roots-"));
  try {
    // macOS paths are POSIX even when this test runs on the Windows CI runner.
    const support = posix.join(home, "Library", "Application Support");
    assert.equal(agentDeckStateRoot("darwin", home), posix.join(support, "AgentDeck"), "fresh installs use AgentDeck");
    await mkdir(posix.join(support, "CodexDeck"), { recursive: true });
    assert.equal(agentDeckStateRoot("darwin", home), posix.join(support, "CodexDeck"), "unmigrated data stays in use");
    await mkdir(posix.join(support, "AgentDeck"));
    assert.equal(agentDeckStateRoot("darwin", home), posix.join(support, "AgentDeck"), "the new directory always wins");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a running plugin follows the launcher's state directory move without a restart", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "agent-deck-follow-"));
  const previous = { HOME: process.env.HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };
  process.env.HOME = home;
  process.env.LOCALAPPDATA = home;
  context.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  const { target, legacy } = stateRoots(process.platform, home, home);
  const identity = { hostId: "8d3c8f7e-4b4e-4a49-9c43-2d1b1f6d1a10", hostName: "before-move" };
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, "host.json"), JSON.stringify(identity));
  assert.equal((await readHostIdentity())?.hostName, "before-move");
  await rename(legacy, target);
  await writeFile(join(target, "host.json"), JSON.stringify({ ...identity, hostName: "after-move" }));
  assert.equal((await readHostIdentity())?.hostName, "after-move");
});

test("LaunchAgent uses a dynamic Node resolver instead of pinning an NVM version", () => {
  const launcher = buildWatcherLaunchScript("/tmp/Agent Deck/runtime.mjs");
  const plist = buildLaunchAgentPlist("/tmp/Agent Deck/watcher-launch.sh");
  assert.match(launcher, /\.nvm\/versions\/node\/\*\/bin\/node/);
  assert.match(launcher, /Contents\/Resources\/cua_node\/bin\/node/);
  assert.match(launcher, /Node\.js 24 or newer/);
  assert.match(plist, /<string>\/bin\/zsh<\/string>/);
  assert.match(plist, /watcher-launch\.sh/);
  assert.match(plist, /watcher\.stderr\.log/);
  assert.doesNotMatch(plist, /\.nvm\/versions\/node\/v\d/);
});

test("manual and double-click launch resolve Node outside an interactive shell", async () => {
  const source = await import("node:fs/promises").then(({ readFile }) =>
    readFile(new URL("../launcher/start-agent-deck.sh", import.meta.url), "utf8"),
  );
  assert.match(source, /\.nvm\/versions\/node\/\*\/bin\/node/);
  assert.match(source, /Contents\/Resources\/cua_node\/bin\/node/);
  assert.match(source, /node_major/);
  assert.doesNotMatch(source, /exec \/usr\/bin\/env node/);
});

test("macOS release packaging preserves executable launchers", async () => {
  const source = await import("node:fs/promises").then(({ readFile }) =>
    readFile(new URL("../scripts/package-macos-release.sh", import.meta.url), "utf8"),
  );
  assert.match(source, /chmod 755/);
  assert.match(source, /start-agent-deck\.sh/);
  assert.match(source, /Start Agent Deck\.command/);
  assert.match(source, /ditto -c -k/);
});

test("macOS discovery reuses only stable metadata while checking fresh candidates and executables", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-discovery-")));
  try {
    const runtime = join(root, "runtime.mjs");
    await build({
      stdin: {
        contents: "export { discoverCodexInstallation } from './launcher/macos/agent-deck-macos.ts';",
        loader: "ts",
        resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      },
      outfile: runtime,
      ...buildOptions("macos", true),
    });
    const scenario = join(root, "scenario.mjs");
    await writeFile(
      scenario,
      `
      import assert from "node:assert/strict";
      import cp from "node:child_process";
      import fs from "node:fs";
      import fsp from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";
      const root = ${JSON.stringify(root)};
      let candidates = [], running = [], nextRunning, generation = 0, plutil = 0, fail = false, race;
      const originalReaddir = fsp.readdir;
      fsp.readdir = (path, ...args) => {
        if (path === "/Applications" || path === join(root, "Applications")) return Promise.resolve([]);
        throw new Error("Unexpected directory read");
      };
      cp.spawnSync = (command, args) => {
        if (command === "/bin/ps") {
          const stdout = running.map((path, index) => (index + 100 + generation) + " 1 Tue Oct 13 10:00:00 2026 " + join(path, "Contents/MacOS/Codex")).join("\\n");
          if (nextRunning) { running = nextRunning; nextRunning = undefined; }
          return { status: 0, stdout, stderr: "" };
        }
        if (command === "/usr/bin/mdfind") return { status: 0, stdout: candidates.join("\\n"), stderr: "" };
        if (command === "/usr/bin/plutil") {
          plutil++;
          if (fail) { fail = false; return { status: 1, stdout: "", stderr: "temporary failure" }; }
          const value = JSON.parse(fs.readFileSync(args[5], "utf8"))[args[1]];
          if (race && args[1] === "CFBundleExecutable") { const change = race; race = undefined; change(); }
          return { status: 0, stdout: value, stderr: "" };
        }
        throw new Error("Unexpected external command");
      };
      cp.spawn = () => { throw new Error("Unexpected child process"); };
      globalThis.fetch = () => { throw new Error("Unexpected network"); };
      syncBuiltinESMExports();
      const { discoverCodexInstallation: discover } = await import(${JSON.stringify(runtime)});
      const metadata = (version = "1.0", id = "com.openai.codex") => ({ CFBundleIdentifier: id, CFBundleExecutable: "Codex", CFBundleShortVersionString: version, CFBundleVersion: "100" });
      const info = path => join(path, "Contents/Info.plist");
      const executable = path => join(path, "Contents/MacOS/Codex");
      const make = (name, version, id) => {
        const path = join(root, name + ".app");
        fs.mkdirSync(join(path, "Contents/MacOS"), { recursive: true });
        fs.writeFileSync(info(path), JSON.stringify(metadata(version, id)));
        fs.writeFileSync(executable(path), "fixture executable");
        return path;
      };
      const first = make("Unusual installation name", "1.0"), foreign = make("Other app", "9.0", "org.example.other");
      candidates = [foreign, first];
      assert.equal((await discover()).appPath, first);
      assert.equal(plutil, 5);
      assert.equal((await discover()).appPath, first);
      assert.equal(plutil, 5, "unchanged candidates must not rerun plutil");
      const exposed = await discover();
      exposed.bundleId = "org.example.modified";
      exposed.version = "99.0";
      assert.equal((await discover()).bundleId, "com.openai.codex", "returned fields must not corrupt metadata reuse");
      assert.equal((await discover()).version, "1.0");

      // An atomic replacement preserves length and timestamps but changes the file identity.
      const old = fs.statSync(info(first));
      fs.writeFileSync(info(first) + ".new", JSON.stringify(metadata("2.0")));
      fs.utimesSync(info(first) + ".new", old.atime, old.mtime);
      fs.renameSync(info(first) + ".new", info(first));
      assert.equal((await discover()).version, "2.0");
      fs.writeFileSync(info(first), JSON.stringify(metadata("2.0", "org.other.appid")));
      await assert.rejects(discover(), /No installed Codex app/);
      fs.writeFileSync(info(first), JSON.stringify(metadata("3.0")));
      assert.equal((await discover()).version, "3.0");

      fs.unlinkSync(executable(first));
      await assert.rejects(discover(), /No installed Codex app/);
      fs.mkdirSync(executable(first));
      await assert.rejects(discover(), /No installed Codex app/);
      fs.rmdirSync(executable(first));
      fs.writeFileSync(executable(first), "restored executable");
      assert.equal((await discover()).appPath, first);

      fs.writeFileSync(info(first), JSON.stringify(metadata("4.0")));
      fail = true;
      await assert.rejects(discover(), /No installed Codex app/);
      assert.equal((await discover()).version, "4.0", "temporary metadata failure must recover");
      fs.writeFileSync(info(first), JSON.stringify(metadata("5.0")));
      race = () => fs.writeFileSync(info(first), JSON.stringify(metadata("5.0", "org.other.appid")));
      await assert.rejects(discover(), /No installed Codex app/, "mixed plist fields must not be trusted");
      await assert.rejects(discover(), /No installed Codex app/);
      fs.writeFileSync(info(first), JSON.stringify(metadata("6.0")));
      assert.equal((await discover()).version, "6.0");
      const fixedTime = new Date("2026-01-01T00:00:00Z");
      fs.utimesSync(info(first), fixedTime, fixedTime);
      await discover();
      const beforeInPlace = fs.statSync(info(first));
      fs.writeFileSync(info(first), JSON.stringify(metadata("6.1")));
      fs.utimesSync(info(first), fixedTime, fixedTime);
      const afterInPlace = fs.statSync(info(first));
      assert.equal(afterInPlace.ino, beforeInPlace.ino);
      assert.equal(afterInPlace.size, beforeInPlace.size);
      assert.equal(afterInPlace.mtimeMs, beforeInPlace.mtimeMs);
      assert.equal((await discover()).version, "6.1", "ctime invalidates equal-sized in-place replacement with restored mtime");

      const second = make("New Codex", "7.0");
      candidates.push(second);
      assert.equal((await discover()).appPath, second);
      running = [first];
      assert.equal((await discover()).appPath, first);
      generation++;
      assert.equal((await discover()).appPath, first, "changed running PID is sampled anew");
      nextRunning = [second];
      assert.equal((await discover()).appPath, second, "second fresh process sample owns running priority");
      running = [];
      process.env.CODEX_DECK_APP_PATH = first;
      assert.equal((await discover()).appPath, second, "explicit path preserves version selection priority");
      candidates = [];
      assert.equal((await discover()).appPath, first, "explicit unusual app path remains discoverable");
      delete process.env.CODEX_DECK_APP_PATH;

      // Disappeared candidates must not retain cached metadata even if the file is unchanged.
      candidates = [second];
      await discover();
      candidates = [first];
      const beforeReappearance = plutil;
      await discover();
      assert.equal(plutil - beforeReappearance, 4);
      fs.renameSync(first, first + ".away");
      await assert.rejects(discover(), /No installed Codex app/);
      fs.renameSync(first + ".away", first);
      const beforeRestoredDirectory = plutil;
      await discover();
      assert.equal(plutil - beforeRestoredDirectory, 4, "missing app directories must evict cached metadata");
      candidates = [first, ...Array.from({ length: 140 }, (_, index) => make("Foreign " + index, "1.0", "org.example.other"))];
      await discover();
      const beforeOverflow = plutil;
      assert.equal((await discover()).appPath, first);
      assert.ok(plutil > beforeOverflow, "metadata retention must remain bounded");
      fsp.readdir = originalReaddir;
      console.log("discovery fixture passed");
    `,
    );
    const result = spawnSync(process.execPath, [scenario], {
      env: { ...process.env, HOME: root, CODEX_DECK_APP_PATH: "" },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /discovery fixture passed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS launcher bounds discovery JSON and recovers after oversized replies", {
  skip: process.platform !== "darwin",
}, async (context) => {
  const execFileAsync = promisify(execFile);
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-launcher-discovery-")));
  const server = createServer();
  let port = 0;
  let mode: "small" | "exact" | "advertised" | "chunked-overflow" = "small";
  const target = () => [
    { type: "page", url: "app://-/index.html", padding: "", webSocketDebuggerUrl: "ws://127.0.0.1:1/main" },
  ];
  const sizedTargets = (size: number) => {
    const base = JSON.stringify(target());
    const overhead = Buffer.byteLength(base);
    return base.replace('"padding":""', `"padding":"${"x".repeat(size - overhead)}"`);
  };
  context.after(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  server.on("request", (request, response) => {
    if (request.url === "/json/version") {
      response.setHeader("Content-Type", "application/json");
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
      response.end(JSON.stringify(target()));
    } else if (mode === "exact") {
      const body = sizedTargets(1024 * 1024);
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
      });
      response.end(body);
    } else if (mode === "advertised") {
      const body = sizedTargets(1024 * 1024 + 1);
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
      });
      response.end(body);
    } else {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(sizedTargets(1024 * 1024 + 1));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as import("node:net").AddressInfo).port;

  const fixtureApp = join(root, "Codex.app");
  await mkdir(join(fixtureApp, "Contents/MacOS"), { recursive: true });
  await writeFile(
    join(fixtureApp, "Contents/Info.plist"),
    JSON.stringify({
      CFBundleIdentifier: "com.openai.codex",
      CFBundleExecutable: "Codex",
      CFBundleShortVersionString: "1.0",
      CFBundleVersion: "100",
    }),
  );
  const executable = join(fixtureApp, "Contents/MacOS/Codex");
  await writeFile(executable, "fixture executable");
  const runtime = join(root, "agent-deck-macos.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../launcher/macos/agent-deck-macos.ts", import.meta.url))],
    outfile: runtime,
    ...buildOptions("macos", true),
  });
  const mockPath = join(root, "mock.mjs");
  await writeFile(
    mockPath,
    `
    import childProcess from "node:child_process";
    import fs from "node:fs";
    import fsp from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    const root = ${JSON.stringify(root)};
    const executable = ${JSON.stringify(executable)};
    fsp.readdir = (path, ...args) => {
      if (path === "/Applications" || path === join(root, "Applications")) return Promise.resolve([]);
      throw new Error("Unexpected directory read");
    };
    childProcess.spawnSync = (command, args) => {
      if (command === "/bin/ps") {
        return { status: 0, stdout: "123 1 Tue Oct 13 10:00:00 2026 " + executable + " --remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}", stderr: "" };
      }
      if (command === "/usr/bin/mdfind") return { status: 0, stdout: "", stderr: "" };
      if (command === "/usr/bin/plutil") {
        return { status: 0, stdout: JSON.parse(fs.readFileSync(args[5], "utf8"))[args[1]], stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "Fixture blocked external command" };
    };
    syncBuiltinESMExports();
  `,
  );
  const dryRun = async () => {
    const result = await execFileAsync(process.execPath, ["--import", mockPath, runtime, "dry-run"], {
      env: { ...process.env, HOME: root, CODEX_DECK_APP_PATH: fixtureApp },
      timeout: 5_000,
    });
    return result.stdout;
  };

  assert.match(await dryRun(), new RegExp(`Reusable loopback bridge: ${port}\\b`));
  mode = "exact";
  assert.match(await dryRun(), new RegExp(`Reusable loopback bridge: ${port}\\b`));
  mode = "advertised";
  assert.match(await dryRun(), /Reusable loopback bridge: none\b/);
  mode = "chunked-overflow";
  assert.match(await dryRun(), /Reusable loopback bridge: none\b/);
  mode = "small";
  assert.match(await dryRun(), new RegExp(`Reusable loopback bridge: ${port}\\b`));
});

test("macOS watcher update fails before stopping on preflight failure, migrates the legacy state root, and reports partial bootstrap failure", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-watcher-install-")));
  try {
    // The installed launch script only searches fixed Node locations; give the fixture HOME one so the
    // test does not depend on Homebrew or a Codex app providing Node 24 on this machine.
    const fixtureNode = join(root, ".nvm/versions/node/v24.0.0/bin");
    await mkdir(fixtureNode, { recursive: true });
    await symlink(process.execPath, join(fixtureNode, "node"));
    const fixtureRuntime = join(root, "runtime.mjs");
    await build({
      entryPoints: [fileURLToPath(new URL("../launcher/macos/agent-deck-macos.ts", import.meta.url))],
      outfile: fixtureRuntime,
      ...buildOptions("macos", true),
    });
    const mockPath = join(root, "mock.mjs");
    const callsPath = join(root, "calls.json");
    await writeFile(
      mockPath,
      `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      // A service that never confirms startup is polled until the real 15 s deadline.
      // Advance the launcher's clock and shorten the poll delay so that loop still
      // exhausts its deadline and reports the same failure without a 15 s pause.
      if (process.env.INSTALL_SCENARIO === "no-ready") {
        const startedAt = Date.now();
        let reads = 0;
        Date.now = () => startedAt + 1_000 * ++reads;
        const settle = globalThis.setTimeout;
        globalThis.setTimeout = (callback, _delay, ...rest) => settle(callback, 0, ...rest);
      }
      let watcher;
      process.on("beforeExit", () => {
        if (!watcher) return;
        const child = watcher;
        watcher = undefined;
        child.once("exit", () => writeFileSync(${JSON.stringify(join(root, "watcher-exited"))}, "exited"));
        child.ref();
        child.kill();
      });
      const original = childProcess.spawnSync;
      const originalSpawn = childProcess.spawn;
      childProcess.spawn = (...args) => {
        if (process.env.CHILD_WATCHER === "true") throw new Error("Fixture blocked external process launch");
        return originalSpawn(...args);
      };
      const calls = [];
      childProcess.spawnSync = (command, args, options) => {
        if (process.env.CHILD_WATCHER === "true") {
          if (command === "/bin/ps") return { status: 0, stdout: "", stderr: "" };
          // Block discovery, app launch/quit, and every external child command.
          return { status: 1, stdout: "", stderr: "Fixture blocked external command" };
        }
        if (command === "/bin/launchctl") {
          calls.push(args);
          writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls));
          if (process.env.INSTALL_SCENARIO === "live" || process.env.INSTALL_SCENARIO === "both") {
            if (args[0] === "bootstrap") watcher = childProcess.spawn("/bin/zsh", [join(process.env.HOME, "Library/Application Support/AgentDeck/watcher-launch.sh")], { env: { ...process.env, CHILD_WATCHER: "true", NODE_OPTIONS: "--import=" + JSON.stringify(${JSON.stringify(mockPath)}) }, stdio: "ignore" });
            watcher?.unref();
            return { status: 0, stdout: args[0] === "print" ? "state = running; pid = " + watcher.pid : "", stderr: "" };
          }
          if (process.env.INSTALL_SCENARIO === "no-ready") return { status: 0, stdout: args[0] === "print" ? "state = running; pid = 777" : "", stderr: "" };
          if (process.env.INSTALL_SCENARIO === "busy") return { status: args[0] === "print" ? 0 : 1, stdout: "state = running", stderr: "fixture busy service" };
          return { status: args[0] === "bootout" ? 0 : 1, stdout: "", stderr: "fixture launchctl failure" };
        }
        if (command === "/bin/zsh" && process.env.PREFLIGHT_FAIL === "true") {
          return { status: 1, stdout: "", stderr: "fixture runtime preflight failure" };
        }
        return original(command, args, options);
      };
      syncBuiltinESMExports();
    `,
    );
    const support = join(root, "Library/Application Support");
    const legacy = join(support, "CodexDeck");
    const current = join(support, "AgentDeck");
    const legacyPlist = join(root, "Library/LaunchAgents/com.simeo.codex-deck.watcher.plist");
    const exists = (path: string) =>
      stat(path).then(
        () => true,
        () => false,
      );
    // A pre-rename install: private files, user icons, the old runtime, and a lock left by a killed watcher.
    await mkdir(join(legacy, "icons"), { recursive: true, mode: 0o700 });
    await mkdir(join(legacy, "watcher.lock"), { mode: 0o700 });
    await writeFile(join(legacy, "watcher.lock/pid"), "999999\n");
    await writeFile(join(legacy, "t3code.json"), '{"token":"legacy-fixture"}\n', { mode: 0o600 });
    await writeFile(join(legacy, "opencode-identity.key"), Buffer.alloc(32, 7), { mode: 0o600 });
    await writeFile(
      join(legacy, "host.json"),
      '{"hostId":"8d3c8f7e-4b4e-4a49-9c43-2d1b1f6d1a10","hostName":"fixture"}\n',
    );
    await writeFile(join(legacy, "icons/FAST.svg"), "<svg/>");
    await writeFile(join(legacy, "codex-deck-macos.mjs"), "// old runtime\n");
    await mkdir(dirname(legacyPlist), { recursive: true });
    await writeFile(legacyPlist, "<plist/>\n");
    for (const scenario of ["preflight", "busy", "live", "bootstrap", "no-ready", "both"]) {
      const preflightFails = scenario === "preflight";
      await writeFile(callsPath, "[]");
      if (scenario === "both") {
        await mkdir(legacy, { mode: 0o700 });
        await writeFile(join(legacy, "t3code.json"), '{"token":"stale-fixture"}\n', { mode: 0o600 });
      }
      const result = spawnSync(process.execPath, ["--import", mockPath, fixtureRuntime, "install"], {
        env: { ...process.env, HOME: root, PREFLIGHT_FAIL: String(preflightFails), INSTALL_SCENARIO: scenario },
        encoding: "utf8",
        timeout: 35_000,
      });
      assert.equal(result.status, scenario === "live" || scenario === "both" ? 0 : 1, result.stderr);
      const calls = JSON.parse(await readFile(callsPath, "utf8")) as string[][];
      if (preflightFails || scenario === "busy") {
        assert.equal(await exists(current), false, `${scenario} must not move the legacy state root`);
        assert.equal(await readFile(join(legacy, "t3code.json"), "utf8"), '{"token":"legacy-fixture"}\n');
        assert.equal(await exists(legacyPlist), true);
      }
      if (preflightFails) {
        assert.match(result.stderr, /fixture runtime preflight failure/);
        assert.deepEqual(calls, [], "preflight failure must not stop the existing service");
      } else if (scenario === "busy") {
        assert.match(result.stderr, /runtime was left unchanged/);
        assert.deepEqual(
          calls.map((args) => args[0]),
          ["bootout", "print"],
        );
        assert.match(calls[0]![1]!, /com\.simeo\.codex-deck\.watcher$/);
      } else if (scenario === "no-ready") {
        assert.match(result.stderr, /did not acquire its lock and confirm startup/);
        assert.doesNotMatch(result.stdout, /installed and watcher running/);
        assert.ok(calls.some((args) => args[0] === "bootstrap"));
        assert.ok(calls.some((args) => args[0] === "print"));
      } else if (scenario === "live") {
        assert.match(result.stdout, /installed and watcher running/);
        assert.match(result.stdout, /Moved Agent Deck data/);
        assert.deepEqual(
          calls.slice(0, 2).map((args) => args[0]),
          ["bootout", "bootout"],
        );
        assert.match(calls[0]![1]!, /com\.simeo\.codex-deck\.watcher$/);
        assert.match(calls[1]![1]!, /com\.xonika9\.agent-deck\.watcher$/);
        assert.equal(await readFile(join(root, "watcher-exited"), "utf8"), "exited");
        await assert.rejects(readFile(join(current, "watcher.lock/pid")));
        assert.equal(await exists(legacy), false, "the legacy state root is moved, not copied");
        assert.equal(await exists(legacyPlist), false, "the old LaunchAgent plist is removed");
        assert.equal(await exists(join(current, "codex-deck-macos.mjs")), false, "the old runtime is removed");
        assert.equal(await exists(join(current, "agent-deck-macos.mjs")), true);
        assert.match(
          await readFile(join(root, "Library/LaunchAgents/com.xonika9.agent-deck.watcher.plist"), "utf8"),
          /<string>com\.xonika9\.agent-deck\.watcher<\/string>[\s\S]*AgentDeck\/watcher-launch\.sh/,
        );
        assert.equal(await readFile(join(current, "t3code.json"), "utf8"), '{"token":"legacy-fixture"}\n');
        assert.equal(await readFile(join(current, "icons/FAST.svg"), "utf8"), "<svg/>");
        assert.equal(
          JSON.parse(await readFile(join(current, "host.json"), "utf8")).hostId,
          "8d3c8f7e-4b4e-4a49-9c43-2d1b1f6d1a10",
        );
        assert.equal((await stat(current)).mode & 0o777, 0o700);
        for (const name of ["t3code.json", "opencode-identity.key"]) {
          assert.equal((await stat(join(current, name))).mode & 0o777, 0o600, `${name} keeps its private mode`);
        }
      } else if (scenario === "both") {
        assert.match(result.stdout, /installed and watcher running/);
        assert.match(result.stderr, /Both .*CodexDeck and .*AgentDeck exist/);
        assert.equal(await readFile(join(legacy, "t3code.json"), "utf8"), '{"token":"stale-fixture"}\n');
        assert.equal(await readFile(join(current, "t3code.json"), "utf8"), '{"token":"legacy-fixture"}\n');
      } else {
        assert.match(result.stderr, /partially failed after stopping the old service/);
        assert.deepEqual(
          calls.map((args) => args[0]),
          ["bootout", "bootout", "bootstrap"],
        );
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS launcher rejects discovery redirects and accepts a valid loopback fixture", {
  skip: process.platform !== "darwin",
}, async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-launcher-redirect-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, "runtime.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../launcher/macos/agent-deck-macos.ts", import.meta.url))],
    outfile: runtime,
    ...buildOptions("macos", true),
  });
  const app = join(root, "Codex.app");
  await mkdir(join(app, "Contents/MacOS"), { recursive: true });
  await writeFile(
    join(app, "Contents/Info.plist"),
    JSON.stringify({
      CFBundleIdentifier: "com.openai.codex",
      CFBundleExecutable: "Codex",
      CFBundleShortVersionString: "1.0",
      CFBundleVersion: "100",
    }),
  );
  await writeFile(join(app, "Contents/MacOS/Codex"), "fixture executable");
  const mockPath = join(root, "mock.mjs");
  await writeFile(
    mockPath,
    `
    import cp from "node:child_process";
    import fs from "node:fs";
    import fsp from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const appPath = process.env.FIXTURE_APP_PATH;
    const port = process.env.FIXTURE_CDP_PORT;
    cp.spawnSync = (command, args) => {
      if (command === "/bin/ps") {
        const line = "4242 1 Tue Oct 13 10:00:00 2026 " + appPath + "/Contents/MacOS/Codex --remote-debugging-address=127.0.0.1 --remote-debugging-port=" + port;
        return { status: 0, stdout: line + "\\n", stderr: "" };
      }
      if (command === "/usr/bin/mdfind") return { status: 0, stdout: appPath + "\\n", stderr: "" };
      if (command === "/usr/bin/plutil") {
        const payload = JSON.parse(fs.readFileSync(args[5], "utf8"));
        return { status: 0, stdout: String(payload[args[1]]), stderr: "" };
      }
      throw new Error("Unexpected external command: " + command);
    };
    fsp.readdir = async () => [];
    syncBuiltinESMExports();
  `,
  );

  for (const scenario of ["valid", "redirect-version", "redirect-list"] as const) {
    let sinkRequests = 0;
    const sink = createServer((request, response) => {
      sinkRequests++;
      response.setHeader("Content-Type", "application/json");
      response.end(
        request.url?.endsWith("/json/version") ? "{}" : JSON.stringify([{ type: "page", url: "app://-/index.html" }]),
      );
    });
    let listRequests = 0;
    let fixturePort = 0;
    let sinkPort = 0;
    const fixture = createServer((request, response) => {
      const path = request.url ?? "";
      if (path === "/json/list") listRequests++;
      const isRedirect =
        (scenario === "redirect-version" && path === "/json/version") ||
        (scenario === "redirect-list" && path === "/json/list");
      if (isRedirect) {
        response.statusCode = 302;
        response.setHeader("Location", `http://127.0.0.1:${sinkPort}${path}`);
        response.end();
        return;
      }
      response.setHeader("Content-Type", "application/json");
      if (path === "/json/version") {
        response.end("{}");
        return;
      }
      if (path === "/json/list") {
        response.end(JSON.stringify([{ type: "page", url: "app://-/index.html" }]));
        return;
      }
      response.statusCode = 404;
      response.end("[]");
    });
    await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
    sinkPort = (sink.address() as AddressInfo).port;
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    fixturePort = (fixture.address() as AddressInfo).port;
    try {
      const { stdout } = await execFileAsync(process.execPath, ["--import", mockPath, runtime, "--dry-run"], {
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          FIXTURE_APP_PATH: app,
          FIXTURE_CDP_PORT: String(fixturePort),
        },
        encoding: "utf8",
        timeout: 10_000,
      });
      if (scenario === "valid") {
        assert.match(stdout, new RegExp(`Reusable loopback bridge: ${fixturePort}\\b`));
        assert.equal(listRequests, 1);
      } else {
        assert.match(stdout, /Reusable loopback bridge: none\b/);
      }
      assert.equal(sinkRequests, 0, `${scenario} must not request the redirect sink`);
      if (scenario === "redirect-version") assert.equal(listRequests, 0);
      if (scenario === "redirect-list") assert.equal(listRequests, 1);
    } finally {
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
      await new Promise<void>((resolve) => sink.close(() => resolve()));
    }
  }
});

test("double-click launcher handles success, decline and accepted restart in actual zsh", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-command-"));
  try {
    const command = join(root, "Start Agent Deck.command");
    await writeFile(command, await readFile(new URL("../launcher/Start Agent Deck.command", import.meta.url)));
    const stub = join(root, "start-agent-deck.sh");
    await writeFile(
      stub,
      '#!/bin/zsh\n[[ "$2" == "--restart" ]] && { print restarted; exit 0; }\nexit $FIXTURE_STATUS\n',
    );
    await chmod(stub, 0o755);
    for (const scenario of [
      { status: "0", input: "", restarted: false },
      { status: "2", input: "no\n", restarted: false },
      { status: "2", input: "yes\n", restarted: true },
    ]) {
      const result = spawnSync("/bin/zsh", [command], {
        env: { ...process.env, FIXTURE_STATUS: scenario.status },
        input: scenario.input,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.includes("restarted"), scenario.restarted);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
