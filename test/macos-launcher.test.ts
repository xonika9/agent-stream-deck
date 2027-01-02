import assert from "node:assert/strict";
import test from "node:test";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { constants } from "node:fs";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
import { WebSocketServer } from "ws";
// @ts-expect-error Build options are shared with plain ESM release scripts.
import { buildOptions } from "../scripts/build-options.mjs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  buildCodexLaunchSpec,
  buildLaunchAgentPlist,
  buildWatcherLaunchScript,
  hasLoopbackDebugAddress,
  parseDebugPort,
} from "../launcher/macos/agent-deck-macos.js";
import { readHostIdentity } from "../src/runtime/host-identity.js";

import { agentDeckStateRoot, stateRoots } from "../src/runtime/paths.js";

const execFileAsync = promisify(execFile);

let cachedMacosRuntime: Promise<Uint8Array> | undefined;
async function writeMacosRuntime(outfile: string): Promise<void> {
  cachedMacosRuntime ??= build({
    entryPoints: [fileURLToPath(new URL("../launcher/macos/agent-deck-macos.ts", import.meta.url))],
    write: false,
    ...buildOptions("macos", true),
  }).then((result) => {
    const file = result.outputFiles?.[0];
    if (!file) throw new Error("esbuild produced no output file for macOS launcher runtime");
    return file.contents;
  });
  await writeFile(outfile, await cachedMacosRuntime);
}

function runNodeAsync(
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      args,
      { env: options.env, encoding: "utf8", timeout: options.timeout },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ status: 0, stdout, stderr });
          return;
        }
        const status = typeof error.code === "number" ? error.code : null;
        resolve({
          status,
          stdout,
          stderr:
            stderr ||
            (error.killed ? `Process killed (${error.signal ?? "timeout"}): ${error.message}` : error.message),
        });
      },
    );
  });
}

async function awaitAllSettled(tasks: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

// Fixture bundles are unsigned. A bundle counts as signed by OpenAI unless its folder holds a "forged" file.
const codesignMock = `if (command === "/usr/bin/codesign") {
  const [verify, strict, flag, requirement, bundle] = args;
  if (verify !== "--verify" || strict !== "--strict" || flag !== "-R" ||
    requirement !== '=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"')
    throw new Error("Unexpected codesign arguments: " + JSON.stringify(args));
  return { status: process.getBuiltinModule("node:fs").existsSync(bundle + "/forged") ? 3 : 0, stdout: "", stderr: "" };
}`;

test("macOS launcher self-test still runs when invoked through a symlinked path", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-self-test-symlink-"));
  try {
    const realDir = join(root, "real");
    await mkdir(realDir);
    const runtime = join(realDir, "agent-deck-macos.mjs");
    await writeMacosRuntime(runtime);
    const linkedDir = join(root, "link");
    await symlink(realDir, linkedDir);
    const result = spawnSync(process.execPath, [join(linkedDir, "agent-deck-macos.mjs"), "self-test"], {
      env: { ...process.env, HOME: root },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /macOS self-test passed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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

test("macOS launcher requires every debug address argument to be loopback", () => {
  assert.equal(
    hasLoopbackDebugAddress("Codex --remote-debugging-address=127.0.0.1 --remote-debugging-port=43123"),
    true,
  );
  assert.equal(hasLoopbackDebugAddress("Codex --remote-debugging-address 127.0.0.1"), true);
  assert.equal(hasLoopbackDebugAddress(`Codex "--remote-debugging-address=127.0.0.1"`), true);
  assert.equal(hasLoopbackDebugAddress(`Codex --remote-debugging-address="127.0.0.1"`), true);
  assert.equal(hasLoopbackDebugAddress(`Codex --remote-debugging-address "127.0.0.1"`), true);
  assert.equal(
    hasLoopbackDebugAddress("Codex --remote-debugging-address=127.0.0.1 --remote-debugging-address=0.0.0.0"),
    false,
  );
  assert.equal(
    hasLoopbackDebugAddress("Codex --remote-debugging-address=0.0.0.0 --remote-debugging-address=127.0.0.1"),
    false,
  );
  assert.equal(hasLoopbackDebugAddress("Codex --remote-debugging-address=0.0.0.0"), false);
  assert.equal(hasLoopbackDebugAddress("Codex --remote-debugging-address"), false);
  assert.equal(hasLoopbackDebugAddress("Codex"), false);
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

test("macOS launcher writes runtime-compatible host identity and preserves stable fields", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-host-identity-")));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const wsPort = address.port;
  server.on("connection", (socket) => {
    let evaluations = 0;
    socket.on("message", (raw) => {
      const { id } = JSON.parse(String(raw)) as { id: number };
      evaluations++;
      // A runtime override connection evaluates the expression and then the native snapshot.
      const value = evaluations === 2 ? { slots: Array.from({ length: 6 }, () => ({})) } : { ready: true };
      socket.send(JSON.stringify({ id, result: { result: { value } } }));
    });
  });
  try {
    const app = join(root, "Codex.app");
    await mkdir(join(app, "Contents", "MacOS"), { recursive: true });
    const infoPath = join(app, "Contents", "Info.plist");
    const writeApp = async (version: string) => {
      await writeFile(
        infoPath,
        JSON.stringify({
          CFBundleIdentifier: "com.openai.codex",
          CFBundleExecutable: "Codex",
          CFBundleShortVersionString: version,
          CFBundleVersion: "100",
        }),
      );
      await writeFile(join(app, "Contents", "MacOS", "Codex"), "fixture executable");
    };
    await writeApp("26.930.31730");
    const runtime = join(root, "runtime.mjs");
    await writeMacosRuntime(runtime);
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const hostNamePath = join(root, "host-name.txt");
    await writeFile(hostNamePath, "Fixture Mac\n");
    const mockPath = join(root, "mock.mjs");
    await writeFile(
      mockPath,
      `
      import childProcess from "node:child_process";
      import fsp from "node:fs/promises";
      import { readFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const home = ${JSON.stringify(home)};
      const appPath = ${JSON.stringify(app)};
      const hostNamePath = ${JSON.stringify(hostNamePath)};
      const wsPort = ${wsPort};
      const originalReaddir = fsp.readdir;
      fsp.readdir = (path, ...args) => {
        if (path === "/Applications" || path === home + "/Applications") return Promise.resolve([]);
        return originalReaddir(path, ...args);
      };
      childProcess.spawnSync = (command, args) => {
        if (command === "/bin/ps") return { status: 0, stdout: "100 1 Mon Dec 15 10:00:00 2026 " + appPath + "/Contents/MacOS/Codex --remote-debugging-address=127.0.0.1 --remote-debugging-port=" + wsPort, stderr: "" };
        if (command === "/usr/bin/mdfind") return { status: 0, stdout: appPath, stderr: "" };
        if (command === "/usr/sbin/scutil") return { status: 0, stdout: readFileSync(hostNamePath, "utf8"), stderr: "" };
        ${codesignMock}
        if (command === "/usr/bin/plutil") {
          return { status: 0, stdout: JSON.parse(readFileSync(args[5], "utf8"))[args[1]], stderr: "" };
        }
        throw new Error("Unexpected external command: " + command);
      };
      childProcess.spawn = () => ({ unref() {} });
      globalThis.fetch = async (input) => {
        if (String(input).endsWith("/json/list")) {
          return new Response(JSON.stringify([{
            type: "page",
            url: "app://deck/index.html",
            webSocketDebuggerUrl: "ws://127.0.0.1:" + wsPort,
          }]));
        }
        return new Response("{}");
      };
      syncBuiltinESMExports();
    `,
    );
    const stateRoot = join(home, "Library/Application Support/AgentDeck");
    const hostPath = join(stateRoot, "host.json");
    const bridgePath = join(stateRoot, "codex-micro-bridge.json");
    const runLauncher = async () => {
      const child = spawn(process.execPath, ["--import", mockPath, runtime, "start"], {
        env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, CODEX_DECK_APP_PATH: "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      const { code, signal } = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      clearTimeout(timer);
      assert.equal(code, 0, stderr || stdout || `signal ${signal}`);
    };

    await runLauncher();
    const first = await readHostIdentity(hostPath);
    assert.ok(first);
    assert.equal(first.platform, "darwin");
    assert.equal(first.hostName, "Fixture Mac");
    assert.match(first.hostId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.equal(first.codexVersion, undefined);
    const firstRaw = JSON.parse(await readFile(hostPath, "utf8"));
    assert.equal(firstRaw.platform, "darwin");
    const firstBridge = JSON.parse(await readFile(bridgePath, "utf8"));
    assert.equal(firstBridge.platform, "darwin");
    assert.equal(firstBridge.hostId, first.hostId);
    assert.equal(firstBridge.codexVersion, "26.930.31730");

    const longVersion = `  ${"26.930.31730-".repeat(6)}  `;
    const boundedVersion = "26.930.31730-".repeat(6).slice(0, 64);
    await writeFile(
      hostPath,
      JSON.stringify({ hostId: first.hostId, hostName: "Fixture Mac", codexVersion: longVersion }),
    );
    await writeFile(hostNamePath, "Renamed Mac\n");
    await writeApp("27.1.0");
    await runLauncher();
    const renamed = await readHostIdentity(hostPath);
    assert.ok(renamed);
    assert.equal(renamed.hostId, first.hostId, "a valid stable host ID is preserved across renames");
    assert.equal(renamed.hostName, "Renamed Mac");
    assert.equal(renamed.platform, "darwin");
    assert.equal(renamed.codexVersion, boundedVersion);
    const renamedRaw = JSON.parse(await readFile(hostPath, "utf8"));
    assert.equal(renamedRaw.platform, "darwin");
    assert.equal(renamedRaw.codexVersion, boundedVersion);
    const renamedBridge = JSON.parse(await readFile(bridgePath, "utf8"));
    assert.equal(renamedBridge.hostId, first.hostId);
    assert.equal(renamedBridge.platform, "darwin");
    assert.equal(
      renamedBridge.codexVersion,
      "27.1.0",
      "the current installation version is authoritative in bridge state",
    );

    const before = await stat(hostPath);
    await runLauncher();
    const after = await stat(hostPath);
    assert.equal(after.ino, before.ino, "an unchanged host identity is not rewritten");
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.deepEqual(await readHostIdentity(hostPath), renamed);

    for (const malformedId of ["-".repeat(36), "00000000-0000-0000-0000-000000000000"]) {
      await writeFile(
        hostPath,
        JSON.stringify({
          hostId: malformedId,
          hostName: "Renamed Mac",
          platform: "darwin",
          codexVersion: boundedVersion,
        }),
      );
      await runLauncher();
      const recovered = await readHostIdentity(hostPath);
      assert.ok(recovered);
      assert.notEqual(recovered.hostId, malformedId, "a malformed host ID must be regenerated");
      assert.match(recovered.hostId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      assert.equal(recovered.platform, "darwin");
      assert.equal(recovered.codexVersion, boundedVersion);
      const recoveredBridge = JSON.parse(await readFile(bridgePath, "utf8"));
      assert.equal(recoveredBridge.hostId, recovered.hostId);
      assert.equal(recoveredBridge.codexVersion, "27.1.0");
    }
  } finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("LaunchAgent plist invokes the dynamic watcher script instead of pinning an NVM version", () => {
  const plist = buildLaunchAgentPlist("/tmp/Agent Deck/watcher-launch.sh");
  assert.match(plist, /<string>\/bin\/zsh<\/string>/);
  assert.match(plist, /watcher-launch\.sh/);
  assert.match(plist, /watcher\.stderr\.log/);
  assert.doesNotMatch(plist, /\.nvm\/versions\/node\/v\d/);
});

test("manual and double-click launch resolve Node 24+ outside an interactive shell", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-start-node-")));
  try {
    const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
    const home = join(root, "home");
    const pathBin = join(root, "path-bin");
    await mkdir(home, { recursive: true });
    await mkdir(pathBin, { recursive: true });
    const runtime = join(root, "agent-deck-macos.mjs");
    await writeFile(runtime, "// fixture runtime\n");
    const writeCandidate = async (path: string, version: string, marker?: string) => {
      await mkdir(dirname(path), { recursive: true });
      const body = marker
        ? `#!/bin/zsh
if [[ "\${1:-}" == "--version" ]]; then
  print -r -- ${quote(version)}
  exit 0
fi
for arg in "$@"; do
  print -r -- "$arg"
done > ${quote(marker)}
exit 29
`
        : `#!/bin/zsh
if [[ "\${1:-}" == "--version" ]]; then
  print -r -- ${quote(version)}
  exit 0
fi
exit 99
`;
      await writeFile(path, body);
      await chmod(path, 0o755);
    };
    await writeCandidate(join(pathBin, "node"), "v23.9.0");
    const scriptPath = join(root, "start-agent-deck.sh");
    const rawScript = await readFile(new URL("../launcher/start-agent-deck.sh", import.meta.url), "utf8");
    const patchedScript = rawScript
      .replaceAll("/opt/homebrew/bin/node", join(root, "opt/homebrew/bin/node"))
      .replaceAll("/usr/local/bin/node", join(root, "usr/local/bin/node"))
      .replaceAll("/Applications/Codex.app", join(root, "Applications/Codex.app"))
      .replaceAll("/Applications/ChatGPT.app", join(root, "Applications/ChatGPT.app"));
    await writeFile(scriptPath, patchedScript);
    await chmod(scriptPath, 0o755);

    const runScript = () =>
      spawnSync("/bin/zsh", [scriptPath, "dry-run"], {
        env: { HOME: home, PATH: `${pathBin}:/bin:/usr/bin` },
        encoding: "utf8",
      });

    const missing = runScript();
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, /Node\.js 24 or newer was not found/);

    const nvmMarker = join(root, "marker-nvm");
    const nvmNode = join(home, ".nvm/versions/node/v24.16.0/bin/node");
    await writeCandidate(nvmNode, "v24.16.0", nvmMarker);
    const viaNvm = runScript();
    assert.equal(viaNvm.status, 29, viaNvm.stderr);
    assert.deepEqual((await readFile(nvmMarker, "utf8")).trimEnd().split("\n"), [runtime, "dry-run"]);

    await rm(join(home, ".nvm"), { recursive: true, force: true });
    const appMarker = join(root, "marker-app");
    await writeCandidate(
      join(root, "Applications/Codex.app/Contents/Resources/cua_node/bin/node"),
      "v24.16.0",
      appMarker,
    );
    const viaApp = runScript();
    assert.equal(viaApp.status, 29, viaApp.stderr);
    assert.deepEqual((await readFile(appMarker, "utf8")).trimEnd().split("\n"), [runtime, "dry-run"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("watcher launch script finds Node across NVM and app bundles when Spotlight is unavailable", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-watcher-node-")));
  try {
    const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
    const runtime = join(root, "runtime.mjs");
    await writeFile(runtime, "// fixture runtime\n");
    const bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    const mdfind = join(bin, "mdfind");
    await writeFile(mdfind, "#!/bin/zsh\nexit 0\n");
    await chmod(mdfind, 0o755);
    const date = join(bin, "date");
    await writeFile(date, "#!/bin/zsh\nprint -r -- 2026-01-01T00:00:00Z\n");
    await chmod(date, 0o755);
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const bundledNode = (app: string) => join(root, "Applications", app, "Contents/Resources/cua_node/bin/node");
    const nvmNode = join(home, ".nvm/versions/node/v24.16.0/bin/node");
    const homebrewNode = join(root, "opt/homebrew/bin/node");
    const writeCandidate = async (path: string, version: string, marker?: string) => {
      await mkdir(dirname(path), { recursive: true });
      const body = marker
        ? `#!/bin/zsh
if [[ "\${1:-}" == "--version" ]]; then
  print -r -- ${quote(version)}
  exit 0
fi
for arg in "$@"; do
  print -r -- "$arg"
done > ${quote(marker)}
exit 23
`
        : `#!/bin/zsh
if [[ "\${1:-}" == "--version" ]]; then
  print -r -- ${quote(version)}
  exit 0
fi
exit 99
`;
      await writeFile(path, body);
      await chmod(path, 0o755);
    };
    await writeCandidate(homebrewNode, "v23.9.0");
    const launch = async (selected?: "nvm" | "Codex.app" | "ChatGPT.app") => {
      await rm(join(root, "Applications"), { recursive: true, force: true });
      await rm(join(home, ".nvm"), { recursive: true, force: true });
      const marker = join(root, selected ? `marker-${selected}` : "marker-none");
      if (selected === "nvm") {
        await writeCandidate(nvmNode, "v24.16.0", marker);
        await writeCandidate(bundledNode("Codex.app"), "v22.0.0");
      } else if (selected) {
        await writeCandidate(bundledNode(selected), "v24.16.0", marker);
        const other = selected === "Codex.app" ? "ChatGPT.app" : "Codex.app";
        await writeCandidate(bundledNode(other), "v22.0.0");
      } else {
        await writeCandidate(bundledNode("Codex.app"), "v23.9.0");
        await writeCandidate(bundledNode("ChatGPT.app"), "v21.0.0");
      }
      const log = join(root, selected ? `watcher-${selected}.log` : "watcher-none.log");
      const scriptPath = join(root, "watcher-launch.sh");
      const script = buildWatcherLaunchScript(runtime, "tok'en with space", log)
        .replaceAll("/opt/homebrew/bin/node", homebrewNode)
        .replaceAll("/usr/local/bin/node", join(root, "usr/local/bin/node"))
        .replaceAll("/Applications/Codex.app", join(root, "Applications/Codex.app"))
        .replaceAll("/Applications/ChatGPT.app", join(root, "Applications/ChatGPT.app"))
        .replaceAll("/usr/bin/mdfind", mdfind)
        .replaceAll("/bin/date", date);
      await writeFile(scriptPath, script);
      await chmod(scriptPath, 0o755);
      const result = spawnSync("/bin/zsh", [scriptPath, "custom 'arg' with space"], {
        env: { ...process.env, HOME: home },
        encoding: "utf8",
      });
      return { result, log, marker };
    };

    for (const selected of ["nvm", "Codex.app", "ChatGPT.app"] as const) {
      const { result, log, marker } = await launch(selected);
      assert.equal(result.status, 23, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
      assert.deepEqual((await readFile(marker, "utf8")).trimEnd().split("\n"), [
        runtime,
        "custom 'arg' with space",
        "tok'en with space",
      ]);
      await assert.rejects(readFile(log));
    }

    const { result, log, marker } = await launch();
    assert.equal(result.status, 78, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
    await assert.rejects(readFile(marker));
    assert.equal(
      await readFile(log, "utf8"),
      "2026-01-01T00:00:00Z [launcher] Node.js 24 or newer was not found; watcher did not start.\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("watcher launch script runs Node from a Spotlight app only when OpenAI signed it", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-watcher-signature-")));
  try {
    const executable = async (path: string, body: string) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `#!/bin/zsh\n${body}\n`);
      await chmod(path, 0o755);
    };
    const forged = join(root, "Forged.app");
    const signed = join(root, "Signed Codex.app");
    for (const app of [forged, signed]) {
      await executable(
        join(app, "Contents/Resources/cua_node/bin/node"),
        `[[ "$1" == "--version" ]] && { print v24.16.0; exit 0; }\nprint -r -- "\${0:A}"`,
      );
    }
    await executable(join(root, "mdfind"), `print -r -- '${forged}'\nprint -r -- '${signed}'`);
    const requirement = '=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"';
    await executable(
      join(root, "codesign"),
      `[[ "$1 $2 $3" == "--verify --strict -R" && "$4" == '${requirement}' && "$5" == '${signed}' ]]`,
    );
    const scriptPath = join(root, "watcher-launch.sh");
    const log = join(root, "watcher.log");
    await writeFile(
      scriptPath,
      buildWatcherLaunchScript(join(root, "runtime.mjs"), "token", log)
        .replaceAll("/opt/homebrew/", `${root}/missing/`)
        .replaceAll("/usr/local/", `${root}/missing/`)
        .replaceAll("/Applications/", `${root}/missing/`)
        .replaceAll("/usr/bin/mdfind", join(root, "mdfind"))
        .replaceAll("/usr/bin/codesign", join(root, "codesign")),
    );
    const launch = () => spawnSync("/bin/zsh", [scriptPath], { env: { HOME: root }, encoding: "utf8" });
    const accepted = launch();
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.stdout.trim(), join(signed, "Contents/Resources/cua_node/bin/node"));

    await executable(join(root, "mdfind"), `print -r -- '${forged}'`);
    const rejected = launch();
    assert.equal(rejected.status, 78, rejected.stderr);
    assert.equal(rejected.stdout, "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS watcher finishes the restart it began and never launches a Codex the user closed", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-watcher-relaunch-")));
  try {
    const runtime = join(root, "runtime.mjs");
    await writeMacosRuntime(runtime);
    const mockPath = join(root, "mock.mjs");
    await writeFile(
      mockPath,
      `
      import cp from "node:child_process";
      import { EventEmitter } from "node:events";
      import fs from "node:fs";
      import fsp from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const scenario = process.env.SCENARIO;
      const app = process.env.FIXTURE_APP_PATH;
      const events = [];
      let clock = Date.now();
      const startedAt = clock;
      let alive = true, terminatedAt;
      Date.now = () => clock;
      // Watcher polls advance a virtual clock; longer guard timers stay real and are cleared before firing.
      const realSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (callback, delay, ...rest) => {
        if (delay > 1_000) return realSetTimeout(callback, delay, ...rest);
        return realSetTimeout(() => { clock += delay; callback(...rest); }, 0);
      };
      process.kill = (pid, signal) => {
        if (pid !== 4242) throw new Error("Unexpected signal target " + pid);
        if (signal === "SIGTERM") {
          if (scenario === "eperm-then-closed") {
            events.push("terminate-eperm");
            terminatedAt = clock;
            throw Object.assign(new Error("denied"), { code: "EPERM" });
          }
          events.push("terminate");
          terminatedAt = clock;
          if (scenario === "forged-after-stop") fs.writeFileSync(app + "/forged", "forged");
          if (scenario !== "slow-exit") alive = false;
          return true;
        }
        if (!alive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return true;
      };
      fsp.readdir = async () => [];
      cp.spawn = (command, args) => {
        if (command !== "/usr/bin/open" || args[args.indexOf("-a") + 1] !== app) throw new Error("Unexpected launch");
        const launches = events.filter((event) => event.startsWith("open")).length;
        const status = scenario === "open-always-fails" || (scenario === "open-fails-once" && launches === 0) ? 1 : 0;
        events.push("open " + status);
        const child = new EventEmitter();
        child.kill = () => {};
        process.nextTick(() => child.emit("exit", status, null));
        return child;
      };
      cp.spawnSync = (command, args) => {
        if (command === "/bin/ps") {
          // The slow process quits after the watcher stopped waiting for it.
          if ((scenario === "slow-exit" || scenario === "eperm-then-closed") && terminatedAt && clock - terminatedAt > 20_000)
            alive = false;
          if (scenario === "user-closed" && clock - startedAt > 20_000) alive = false;
          if (clock - startedAt > 180_000) {
            fs.writeFileSync(process.env.EVENTS_PATH, JSON.stringify(events));
            process.exit(0);
          }
          const codex = alive ? "4242 1 Tue Oct 13 10:00:00 2026 " + app + "/Contents/MacOS/Codex\\n" : "";
          return { status: 0, stdout: "1 0 Tue Oct 13 10:00:00 2026 /sbin/launchd\\n" + codex, stderr: "" };
        }
        if (command === "/usr/bin/mdfind") return { status: 0, stdout: app, stderr: "" };
        ${codesignMock}
        if (command === "/usr/bin/plutil")
          return { status: 0, stdout: JSON.parse(fs.readFileSync(args[5], "utf8"))[args[1]], stderr: "" };
        throw new Error("Unexpected external command " + command);
      };
      globalThis.fetch = () => { throw new Error("Unexpected network"); };
      syncBuiltinESMExports();
    `,
    );
    const scenarios = [
      ["open-fails-once", ["terminate", "open 1", "open 0"]],
      ["open-always-fails", ["terminate", "open 1", "open 1", "open 1"]],
      ["slow-exit", ["terminate", "open 0"]],
      ["forged-after-stop", ["terminate"]],
      ["eperm-then-closed", ["terminate-eperm"]],
      ["user-closed", []],
    ] as const;
    await awaitAllSettled(
      scenarios.map(async ([scenario, expected]) => {
        const scenarioRoot = await realpath(await mkdtemp(join(tmpdir(), `codex-watcher-relaunch-${scenario}-`)));
        try {
          const app = join(scenarioRoot, "Codex.app");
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
          const home = join(scenarioRoot, "home");
          const state = join(home, "Library/Application Support/AgentDeck");
          await mkdir(state, { recursive: true });
          // A previously healthy bridge makes the running, now unbridged process eligible for recovery.
          await writeFile(
            join(state, "watcher-state.json"),
            JSON.stringify({ initialized: true, hadHealthyBridge: true, recoveryAttempts: [] }),
          );
          const eventsPath = join(home, "events.json");
          const result = await runNodeAsync(["--import", mockPath, runtime, "watch"], {
            env: {
              ...process.env,
              HOME: home,
              CODEX_DECK_APP_PATH: "",
              SCENARIO: scenario,
              EVENTS_PATH: eventsPath,
              FIXTURE_APP_PATH: app,
            },
            timeout: 30_000,
          });
          assert.equal(result.status, 0, `${scenario}: ${result.stderr}`);
          const log = await readFile(join(state, "watcher.log"), "utf8");
          assert.deepEqual(JSON.parse(await readFile(eventsPath, "utf8")), expected, `${scenario}\n${log}`);
        } finally {
          await rm(scenarioRoot, { recursive: true, force: true });
        }
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS release packaging reads its version from quoted roots and names versioned archives", {
  skip: process.platform !== "darwin",
}, async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "agent-deck-package-")));
  try {
    const root = join(parent, "agent's deck");
    const scripts = join(root, "scripts");
    const launcher = join(root, "release/agent-deck-launcher-macos");
    const stubBin = join(parent, "stub bin");
    const outside = join(parent, "outside");
    await mkdir(scripts, { recursive: true });
    await mkdir(launcher, { recursive: true });
    await mkdir(stubBin, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "sentinel"), "unchanged\n");
    await writeFile(
      join(scripts, "package-macos-release.sh"),
      await readFile(new URL("../scripts/package-macos-release.sh", import.meta.url)),
    );
    await writeFile(join(root, "package.json"), '{"version":"31.2.3.4"}\n');
    const executable = join(launcher, "start-agent-deck.sh");
    const command = join(launcher, "Start Agent Deck.command");
    await writeFile(executable, "#!/bin/zsh\n");
    await writeFile(command, "#!/bin/zsh\n");
    await chmod(executable, 0o600);
    await chmod(command, 0o600);
    await symlink(process.execPath, join(stubBin, "node"));
    const log = join(parent, "ditto.log");
    await writeFile(
      join(stubBin, "ditto"),
      '#!/bin/zsh\nprint -r -- "count:$#" >> "$DITTO_LOG"\nfor arg in "$@"; do print -r -- "arg:$arg" >> "$DITTO_LOG"; done\n',
    );
    await chmod(join(stubBin, "ditto"), 0o755);

    for (const scenario of [
      { override: undefined, version: "31.2.3.4" },
      { override: "32.1.2.5", version: "32.1.2.5" },
    ]) {
      const expectedOutput = join(root, `outputs/agent-deck-launcher-macos-v${scenario.version}.zip`);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: outside,
        PATH: `${stubBin}:${process.env.PATH}`,
        DITTO_LOG: log,
      };
      if (scenario.override === undefined) delete env.CODEX_DECK_RELEASE_VERSION;
      else env.CODEX_DECK_RELEASE_VERSION = scenario.override;
      const result = spawnSync("/bin/zsh", [join(scripts, "package-macos-release.sh")], { env, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout.trim(), `macOS launcher archive created: ${expectedOutput}`);
      assert.equal(
        await readFile(log, "utf8"),
        [
          "count:6",
          "arg:-c",
          "arg:-k",
          "arg:--norsrc",
          "arg:--keepParent",
          `arg:${launcher}`,
          `arg:${expectedOutput}`,
          "",
        ].join("\n"),
      );
      await rm(log);
      for (const path of [executable, command]) {
        assert.equal((await stat(path)).mode & 0o777, 0o755, `${path} must stay executable`);
      }
    }

    assert.deepEqual((await readdir(parent)).sort(), ["agent's deck", "outside", "stub bin"]);
    assert.deepEqual((await readdir(outside)).sort(), ["sentinel"]);
    assert.equal(await readFile(join(outside, "sentinel"), "utf8"), "unchanged\n");
    assert.deepEqual(await readdir(join(root, "outputs")), []);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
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
      let candidates = [], running = [], nextRunning, generation = 0, plutil = 0, fail = false, race, processFailure, mdfindFailure;
      const originalReaddir = fsp.readdir;
      fsp.readdir = (path, ...args) => {
        if (path === "/Applications" || path === join(root, "Applications")) return Promise.resolve([]);
        throw new Error("Unexpected directory read");
      };
      cp.spawnSync = (command, args, options = {}) => {
        if (!Number.isFinite(options.timeout) || options.timeout <= 0) throw new Error("Missing finite timeout for " + command);
        if (command === "/bin/ps") {
          if (processFailure === "etimedout") return { status: null, stdout: null, stderr: null, error: Object.assign(new Error("spawnSync /bin/ps ETIMEDOUT"), { code: "ETIMEDOUT" }) };
          if (processFailure === "null") return { status: 0, stdout: null, stderr: "" };
          if (processFailure === "empty") return { status: 0, stdout: "", stderr: "" };
          const stdout = ["1 0 Tue Oct 13 10:00:00 2026 /sbin/launchd", ...running.map((path, index) => (index + 100 + generation) + " 1 Tue Oct 13 10:00:00 2026 " + join(path, "Contents/MacOS/Codex"))].join("\\n");
          if (nextRunning) { running = nextRunning; nextRunning = undefined; }
          return { status: 0, stdout, stderr: "" };
        }
        if (command === "/usr/bin/mdfind") {
          if (mdfindFailure === "etimedout") return { status: null, stdout: null, stderr: null, error: Object.assign(new Error("spawnSync /usr/bin/mdfind ETIMEDOUT"), { code: "ETIMEDOUT" }) };
          if (mdfindFailure === "null") return { status: 0, stdout: null, stderr: "" };
          return { status: 0, stdout: candidates.join("\\n"), stderr: "" };
        }
        ${codesignMock}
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

      const forged = make("Codex", "9999");
      fs.writeFileSync(join(forged, "forged"), "");
      candidates.push(forged);
      assert.equal((await discover()).appPath, first, "a bundle without the OpenAI signature loses to a signed one");
      assert.equal((await discover()).appPath, first, "the cached rejection stays a rejection");
      running = [forged];
      assert.equal((await discover()).appPath, first, "running does not make a forged bundle trusted");
      running = [];
      candidates = [forged];
      await assert.rejects(discover(), /No installed Codex app/);
      // A bundle verified halfway through a copy keeps its Info.plist; the rejection must expire.
      fs.unlinkSync(join(forged, "forged"));
      const realNow = Date.now;
      Date.now = () => realNow() + 61_000;
      assert.equal((await discover()).version, "9999", "a completed copy is accepted later");
      Date.now = realNow;
      candidates = [first];

      const second = make("New Codex", "7.0");
      candidates.push(second);
      assert.equal((await discover()).appPath, second);
      running = [first];
      assert.equal((await discover()).appPath, first);
      generation++;
      assert.equal((await discover()).appPath, first, "changed running PID is sampled anew");
      nextRunning = [second];
      assert.equal(
        (await discover()).appPath,
        first,
        "a process started after this iteration's one snapshot is not visible until the next discovery",
      );
      assert.equal((await discover()).appPath, second, "the next iteration's fresh process sample owns running priority");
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

      // Spotlight is optional metadata discovery: a timeout or missing output falls back to process candidates.
      candidates = [];
      running = [first];
      mdfindFailure = "etimedout";
      assert.equal((await discover()).appPath, first, "a timed-out mdfind must fall back to process candidates");
      mdfindFailure = "null";
      assert.equal((await discover()).appPath, first, "missing mdfind output must fall back to process candidates");
      mdfindFailure = undefined;

      // The process listing is mandatory: an inconclusive listing must fail instead of looking empty.
      running = [];
      candidates = [first];
      for (const failure of ["etimedout", "null", "empty"]) {
        processFailure = failure;
        const expected = failure === "etimedout" ? /ETIMEDOUT/ : failure === "null" ? /produced no output/ : /process listing was empty/;
        await assert.rejects(discover(), expected);
      }
      processFailure = undefined;
      assert.equal((await discover()).appPath, first, "discovery recovers after a conclusive process listing");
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

test("macOS discovery samples processes once per call while preserving bundle and running-process selection", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-discovery-single-ps-")));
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
      let candidates = [], running = [], psCalls = 0;
      const originalReaddir = fsp.readdir;
      fsp.readdir = (path, ...args) => {
        if (path === "/Applications" || path === join(root, "Applications")) return Promise.resolve([]);
        return originalReaddir(path, ...args);
      };
      cp.spawnSync = (command, args, options = {}) => {
        if (!Number.isFinite(options.timeout) || options.timeout <= 0) throw new Error("Missing finite timeout for " + command);
        if (command === "/bin/ps") {
          psCalls++;
          const stdout = ["1 0 Tue Oct 13 10:00:00 2026 /sbin/launchd", ...running.map((path, index) => (100 + index) + " 1 Tue Oct 13 10:00:00 2026 " + join(path, "Contents/MacOS/Codex"))].join("\\n");
          return { status: 0, stdout, stderr: "" };
        }
        if (command === "/usr/bin/mdfind") return { status: 0, stdout: candidates.join("\\n"), stderr: "" };
        ${codesignMock}
        if (command === "/usr/bin/plutil") {
          const value = JSON.parse(fs.readFileSync(args[5], "utf8"))[args[1]];
          return { status: 0, stdout: value, stderr: "" };
        }
        throw new Error("Unexpected external command: " + command);
      };
      cp.spawn = () => { throw new Error("Unexpected child process"); };
      globalThis.fetch = () => { throw new Error("Unexpected network"); };
      syncBuiltinESMExports();
      const { discoverCodexInstallation: discover } = await import(${JSON.stringify(runtime)});
      const make = (name, version) => {
        const path = join(root, name + ".app");
        fs.mkdirSync(join(path, "Contents/MacOS"), { recursive: true });
        fs.writeFileSync(join(path, "Contents/Info.plist"), JSON.stringify({
          CFBundleIdentifier: "com.openai.codex",
          CFBundleExecutable: "Codex",
          CFBundleShortVersionString: version,
          CFBundleVersion: "100",
        }));
        fs.writeFileSync(join(path, "Contents/MacOS/Codex"), "fixture executable");
        return path;
      };
      const older = make("Older Codex", "1.0");
      const newer = make("Newer Codex", "2.0");
      candidates = [older, newer];
      running = [older];
      let before = psCalls;
      assert.equal((await discover()).appPath, older, "a running older bundle ranks before a newer idle bundle");
      assert.equal(psCalls - before, 1, "joining running processes must use the one snapshot");
      assert.equal(psCalls, 1, "discovery must invoke /bin/ps exactly once");

      running = [];
      before = psCalls;
      const newest = await discover();
      assert.equal(newest.appPath, newer, "an idle higher version wins when nothing is running");
      assert.equal(newest.version, "2.0");
      assert.equal(newest.bundleId, "com.openai.codex");
      assert.equal(psCalls - before, 1);
      assert.equal(psCalls, 2);

      candidates = [];
      running = [older];
      before = psCalls;
      assert.equal((await discover()).appPath, older, "a ppid=1 process candidate remains discoverable without Spotlight");
      assert.equal(psCalls - before, 1, "process candidate discovery and running priority share one snapshot");
      assert.equal(psCalls, 3);
      fsp.readdir = originalReaddir;
      console.log("single discovery snapshot passed");
      `,
    );
    const result = spawnSync(process.execPath, [scenario], {
      env: { ...process.env, HOME: root, CODEX_DECK_APP_PATH: "" },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /single discovery snapshot passed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS watcher pending relaunch uses one process snapshot per iteration", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-watcher-single-ps-")));
  try {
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
    const runtime = join(root, "runtime.mjs");
    await writeMacosRuntime(runtime);
    const mockPath = join(root, "mock.mjs");
    await writeFile(
      mockPath,
      `
      import cp from "node:child_process";
      import { EventEmitter } from "node:events";
      import fs from "node:fs";
      import fsp from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const app = ${JSON.stringify(app)};
      const eventsPath = ${JSON.stringify(join(root, "events.json"))};
      const events = [];
      let psCalls = 0;
      let clock = Date.now();
      let alive = true;
      Date.now = () => clock;
      const realSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (callback, delay, ...rest) => {
        if (delay > 1_000) return realSetTimeout(callback, delay, ...rest);
        return realSetTimeout(() => { clock += delay; callback(...rest); }, 0);
      };
      process.kill = (pid, signal) => {
        if (pid !== 4242) throw new Error("Unexpected signal target " + pid);
        if (signal === "SIGTERM") {
          events.push({ type: "terminate", psCalls });
          alive = false;
          return true;
        }
        if (!alive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return true;
      };
      fsp.readdir = async () => [];
      cp.spawn = (command, args) => {
        if (command !== "/usr/bin/open" || args[args.indexOf("-a") + 1] !== app) throw new Error("Unexpected launch");
        const launches = events.filter((event) => event.type === "open").length;
        events.push({ type: "open", status: launches === 0 ? 1 : 0, psCalls });
        const child = new EventEmitter();
        child.kill = () => {};
        process.nextTick(() => child.emit("exit", launches === 0 ? 1 : 0, null));
        if (launches === 1) {
          fs.writeFileSync(eventsPath, JSON.stringify(events));
          process.exit(0);
        }
        return child;
      };
      cp.spawnSync = (command, args) => {
        if (command === "/bin/ps") {
          psCalls++;
          const codex = alive ? "4242 1 Tue Oct 13 10:00:00 2026 " + app + "/Contents/MacOS/Codex\\n" : "";
          return { status: 0, stdout: "1 0 Tue Oct 13 10:00:00 2026 /sbin/launchd\\n" + codex, stderr: "" };
        }
        if (command === "/usr/bin/mdfind") return { status: 0, stdout: app, stderr: "" };
        ${codesignMock}
        if (command === "/usr/bin/plutil")
          return { status: 0, stdout: JSON.parse(fs.readFileSync(args[5], "utf8"))[args[1]], stderr: "" };
        throw new Error("Unexpected external command " + command);
      };
      globalThis.fetch = () => { throw new Error("Unexpected network"); };
      syncBuiltinESMExports();
      `,
    );
    const home = join(root, "home");
    const state = join(home, "Library/Application Support/AgentDeck");
    await mkdir(state, { recursive: true });
    await writeFile(
      join(state, "watcher-state.json"),
      JSON.stringify({ initialized: true, hadHealthyBridge: true, recoveryAttempts: [] }),
    );
    const result = spawnSync(process.execPath, ["--import", mockPath, runtime, "watch"], {
      env: { ...process.env, HOME: home, CODEX_DECK_APP_PATH: "" },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const events = JSON.parse(await readFile(join(root, "events.json"), "utf8")) as Array<{
      type: string;
      status?: number;
      psCalls: number;
    }>;
    assert.deepEqual(
      events.map((event) => event.type),
      ["terminate", "open", "open"],
    );
    assert.equal(events[1]!.status, 1);
    assert.equal(events[2]!.status, 0);
    assert.ok(events[1]!.psCalls >= 1);
    assert.equal(
      events[2]!.psCalls - events[1]!.psCalls,
      1,
      "the pending relaunch retry consumes exactly one fresh process snapshot on the next iteration",
    );
    const log = await readFile(join(state, "watcher.log"), "utf8");
    assert.match(log, /Codex relaunch attempt 1 failed/);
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
  await writeMacosRuntime(runtime);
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
      ${codesignMock}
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

test("macOS launcher never launches or terminates after an inconclusive process listing and falls back for optional metadata", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-launch-guard-")));
  try {
    const runtime = join(root, "runtime.mjs");
    await writeMacosRuntime(runtime);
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
    const eventsPath = join(root, "events.json");
    await writeFile(
      mockPath,
      `
      import cp from "node:child_process";
      import { EventEmitter } from "node:events";
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";
      const root = ${JSON.stringify(root)};
      const events = { spawns: [], kills: [], commands: [] };
      const save = () => fs.writeFileSync(${JSON.stringify(eventsPath)}, JSON.stringify(events));
      process.kill = (pid, signal) => { events.kills.push([pid, signal]); save(); return true; };
      cp.spawnSync = (command, args, options = {}) => {
        if (command !== "/usr/bin/plutil" && (!Number.isFinite(options.timeout) || options.timeout <= 0)) {
          throw new Error("Missing finite timeout for " + command);
        }
        events.commands.push({ command, timeout: options.timeout });
        save();
        if (command === "/bin/ps") {
          if (process.env.PS_MODE === "etimedout") return { status: null, stdout: null, stderr: null, error: Object.assign(new Error("spawnSync /bin/ps ETIMEDOUT"), { code: "ETIMEDOUT" }) };
          if (process.env.PS_MODE === "null") return { status: 0, stdout: null, stderr: "" };
          return { status: 0, stdout: "1 0 Mon Dec 15 10:00:00 2026 /sbin/launchd", stderr: "" };
        }
        if (command === "/usr/bin/mdfind") {
          if (process.env.OPTIONAL_MODE === "etimedout") return { status: null, stdout: null, stderr: null, error: Object.assign(new Error("spawnSync /usr/bin/mdfind ETIMEDOUT"), { code: "ETIMEDOUT" }) };
          if (process.env.OPTIONAL_MODE === "null") return { status: 0, stdout: null, stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        }
        if (command === "/usr/sbin/scutil") {
          if (process.env.OPTIONAL_MODE === "etimedout") return { status: null, stdout: null, stderr: null, error: Object.assign(new Error("spawnSync /usr/sbin/scutil ETIMEDOUT"), { code: "ETIMEDOUT" }) };
          if (process.env.OPTIONAL_MODE === "null") return { status: 0, stdout: null, stderr: "" };
          return { status: 0, stdout: "Fixture Mac", stderr: "" };
        }
        ${codesignMock}
        if (command === "/usr/bin/plutil") {
          if (!Number.isFinite(options.timeout) || options.timeout <= 0) throw new Error("Missing finite timeout for plutil");
          const value = JSON.parse(fs.readFileSync(args[5], "utf8"))[args[1]];
          return { status: 0, stdout: value, stderr: "" };
        }
        throw new Error("Unexpected external command: " + command);
      };
      cp.spawn = (command, args) => { events.spawns.push([command, ...args]); save(); const child = new EventEmitter(); process.nextTick(() => child.emit("exit", Number(process.env.OPEN_STATUS ?? 0), null)); return child; };
      globalThis.fetch = async (input) => {
        const port = new URL(String(input)).port;
        return new Response(
          JSON.stringify([
            { type: "page", url: "app://index.html", webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/" },
          ]),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      };
      syncBuiltinESMExports();
    `,
    );
    const runLauncher = (env: Record<string, string>) =>
      spawnSync(process.execPath, ["--import", mockPath, runtime, "start", "--restart"], {
        env: { ...process.env, HOME: root, CODEX_DECK_APP_PATH: app, PS_MODE: "ok", OPTIONAL_MODE: "ok", ...env },
        encoding: "utf8",
        timeout: 15_000,
      });
    const readEvents = async () =>
      JSON.parse(await readFile(eventsPath, "utf8")) as {
        spawns: string[][];
        kills: unknown[];
        commands: Array<{ command: string; timeout?: number }>;
      };

    for (const [mode, expected] of [
      ["etimedout", /ETIMEDOUT/],
      ["null", /produced no output/],
    ] as const) {
      const result = runLauncher({ PS_MODE: mode });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, expected);
      const events = await readEvents();
      assert.deepEqual(events.spawns, [], `${mode} process listing must not launch Codex`);
      assert.deepEqual(events.kills, [], `${mode} process listing must not terminate Codex`);
      const ps = events.commands.filter((entry) => entry.command === "/bin/ps");
      assert.ok(ps.length > 0 && ps.every((entry) => Number.isFinite(entry.timeout) && entry.timeout! > 0));
    }

    const refused = runLauncher({ OPEN_STATUS: "1" });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /\/usr\/bin\/open failed to launch Codex \(exit 1\)/);

    for (const mode of ["etimedout", "null"]) {
      const result = runLauncher({ OPTIONAL_MODE: mode });
      assert.equal(result.status, 1, result.stderr);
      const events = await readEvents();
      assert.equal(events.spawns.length, 1, `${mode} optional metadata must not block launch`);
      assert.equal(events.spawns[0]![0], "/usr/bin/open");
      for (const command of ["/usr/bin/mdfind", "/usr/sbin/scutil", "/usr/bin/plutil"]) {
        const calls = events.commands.filter((entry) => entry.command === command);
        assert.ok(calls.length > 0, `${command} must be invoked`);
        assert.ok(
          calls.every((entry) => Number.isFinite(entry.timeout) && entry.timeout! > 0),
          `${command} needs a finite timeout`,
        );
      }
      const host = JSON.parse(await readFile(join(root, "Library/Application Support/AgentDeck/host.json"), "utf8"));
      assert.equal(host.hostName, hostname(), `${mode} optional metadata must fall back to the local hostname`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS watcher update fails before stopping on preflight failure, migrates the legacy state root, and reports partial bootstrap failure", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-watcher-install-")));
  try {
    const fixtureRuntime = join(root, "runtime.mjs");
    await writeMacosRuntime(fixtureRuntime);
    const mockPath = join(root, "mock.mjs");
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
        child.once("exit", () => writeFileSync(join(process.env.HOME, "watcher-exited"), "exited"));
        child.ref();
        child.kill();
      });
      const original = childProcess.spawnSync;
      const originalSpawn = childProcess.spawn;
      childProcess.spawn = (...args) => {
        if (process.env.CHILD_WATCHER === "true") throw new Error("Fixture blocked external process launch");
        return originalSpawn(...args);
      };
      const callsPath = process.env.CALLS_PATH;
      const calls = [];
      childProcess.spawnSync = (command, args, options) => {
        if (process.env.CHILD_WATCHER === "true") {
          if (command === "/bin/ps") return { status: 0, stdout: "100 1 Mon Dec 15 10:00:00 2026 " + appPath + "/Contents/MacOS/Codex --remote-debugging-address=127.0.0.1 --remote-debugging-port=" + wsPort, stderr: "" };
          // Block discovery, app launch/quit, and every external child command.
          return { status: 1, stdout: "", stderr: "Fixture blocked external command" };
        }
        if (command === "/bin/launchctl") {
          calls.push(args);
          writeFileSync(callsPath, JSON.stringify(calls));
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
    const exists = (path: string) =>
      stat(path).then(
        () => true,
        () => false,
      );
    await awaitAllSettled(
      ["preflight", "busy", "live", "bootstrap", "no-ready", "both"].map(async (scenario) => {
        const scenarioRoot = await realpath(await mkdtemp(join(tmpdir(), `codex-watcher-install-${scenario}-`)));
        let connect: ReturnType<typeof spawn> | undefined;
        try {
          // The installed launch script only searches fixed Node locations; give the fixture HOME one so the
          // test does not depend on Homebrew or a Codex app providing Node 24 on this machine.
          const fixtureNode = join(scenarioRoot, ".nvm/versions/node/v24.0.0/bin");
          await mkdir(fixtureNode, { recursive: true });
          await symlink(process.execPath, join(fixtureNode, "node"));
          const callsPath = join(scenarioRoot, "calls.json");
          await writeFile(callsPath, "[]");
          const support = join(scenarioRoot, "Library/Application Support");
          const legacy = join(support, "CodexDeck");
          const current = join(support, "AgentDeck");
          const legacyPlist = join(scenarioRoot, "Library/LaunchAgents/com.simeo.codex-deck.watcher.plist");
          if (scenario === "both") {
            // Seed both an existing migrated state root and a stale legacy directory.
            await mkdir(join(current, "icons"), { recursive: true, mode: 0o700 });
            await writeFile(join(current, "t3code.json"), '{"token":"legacy-fixture"}\n', { mode: 0o600 });
            await writeFile(join(current, "opencode-identity.key"), Buffer.alloc(32, 7), { mode: 0o600 });
            await writeFile(
              join(current, "host.json"),
              '{"hostId":"8d3c8f7e-4b4e-4a49-9c43-2d1b1f6d1a10","hostName":"fixture"}\n',
            );
            await writeFile(join(current, "icons/FAST.svg"), "<svg/>");
            await mkdir(join(legacy, "watcher.lock"), { recursive: true, mode: 0o700 });
            await writeFile(join(legacy, "watcher.lock/pid"), `${process.pid}\n`);
            await writeFile(join(legacy, "t3code.json"), '{"token":"stale-fixture"}\n', { mode: 0o600 });
          } else {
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
          }
          const preflightFails = scenario === "preflight";
          if (scenario === "live") {
            // A T3 connect command still pairing after both watchers stopped; it releases its lock when done.
            connect = spawn(
              process.execPath,
              [
                "-e",
                `const fs = require("node:fs"), [calls, legacy, seen] = process.argv.slice(1);
                const lock = legacy + "/t3code-connect.lock";
                fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "a".repeat(32) }), { mode: 0o600 });
                const timer = setInterval(() => {
                  let stopped = 0;
                  try { stopped = JSON.parse(fs.readFileSync(calls, "utf8")).length; } catch {}
                  if (stopped < 2) return;
                  clearInterval(timer);
                  setTimeout(() => { fs.writeFileSync(seen, String(fs.existsSync(legacy))); fs.rmSync(lock, { force: true }); }, 400);
                }, 10);`,
                callsPath,
                legacy,
                join(scenarioRoot, "legacy-during-connect"),
              ],
              { stdio: "ignore" },
            );
            const lockDeadline = Date.now() + 15_000;
            while (!(await exists(join(legacy, "t3code-connect.lock")))) {
              if (connect.exitCode !== null) {
                throw new Error(`fixture connect process exited with ${connect.exitCode}`);
              }
              if (Date.now() >= lockDeadline) throw new Error("fixture connect process did not create its lock");
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          }
          const result = await runNodeAsync(["--import", mockPath, fixtureRuntime, "install"], {
            env: {
              ...process.env,
              HOME: scenarioRoot,
              CALLS_PATH: callsPath,
              PREFLIGHT_FAIL: String(preflightFails),
              INSTALL_SCENARIO: scenario,
            },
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
            assert.equal(
              await readFile(join(scenarioRoot, "legacy-during-connect"), "utf8"),
              "true",
              "the state root must not move while a T3 connect command holds its lock",
            );
            assert.deepEqual(
              calls.slice(0, 2).map((args) => args[0]),
              ["bootout", "bootout"],
            );
            assert.match(calls[0]![1]!, /com\.simeo\.codex-deck\.watcher$/);
            assert.match(calls[1]![1]!, /com\.xonika9\.agent-deck\.watcher$/);
            assert.equal(await readFile(join(scenarioRoot, "watcher-exited"), "utf8"), "exited");
            await assert.rejects(readFile(join(current, "watcher.lock/pid")));
            assert.equal(await exists(legacy), false, "the legacy state root is moved, not copied");
            assert.equal(await exists(legacyPlist), false, "the old LaunchAgent plist is removed");
            assert.equal(await exists(join(current, "codex-deck-macos.mjs")), false, "the old runtime is removed");
            assert.equal(await exists(join(current, "agent-deck-macos.mjs")), true);
            assert.match(
              await readFile(join(scenarioRoot, "Library/LaunchAgents/com.xonika9.agent-deck.watcher.plist"), "utf8"),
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
        } finally {
          if (connect && connect.exitCode === null) {
            connect.kill();
            await once(connect, "exit").catch(() => {});
          }
          await rm(scenarioRoot, { recursive: true, force: true });
        }
      }),
    );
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
  await writeMacosRuntime(runtime);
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
      ${codesignMock}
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

test("macOS Codex termination treats ESRCH as exited, propagates EPERM, and never force-kills on timeout", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-terminate-")));
  try {
    const app = join(root, "app");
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
    const runtime = join(root, "runtime.mjs");
    await writeMacosRuntime(runtime);
    const mockPath = join(root, "mock.mjs");
    await writeFile(
      mockPath,
      `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
      import fsp from "node:fs/promises";
      import { join } from "node:path";
      const root = ${JSON.stringify(root)};
      const app = process.env.CODEX_DECK_APP_PATH;
      const newerApp = process.env.NEWER_APP_PATH;
      const executablePath = join(app, "Contents/MacOS/Codex");
      const pid = 4242;
      let terminated = false;
      const scenario = process.env.SIGNAL_SCENARIO;
      const signalsPath = join(root, "signals-" + scenario + ".log");
      const launchedPath = join(root, "launched-" + scenario + ".json");
      const originalSetTimeout = globalThis.setTimeout;
      if (scenario === "delayed-esrch" || scenario === "still-running") {
        globalThis.setTimeout = (callback, _delay, ...rest) => originalSetTimeout(callback, 0, ...rest);
      }
      if (scenario === "still-running") {
        const startedAt = Date.now();
        let ticks = 0;
        Date.now = () => startedAt + 1_000 * ++ticks;
      }
      const signalError = (code) => Object.assign(new Error("fixture " + code), { code });
      let probes = 0;
      // Intercept every signal; unexpected targets or signals must fail the scenario.
      process.kill = (target, signal) => {
        appendFileSync(signalsPath, target + " " + (signal ?? 0) + "\\n");
        if (target !== pid) throw new Error("Unexpected signal target " + target);
        if (signal === undefined || signal === 0) {
          probes++;
          if (scenario === "delayed-esrch") {
            if (probes <= 2) return true;
            throw signalError("ESRCH");
          }
          if (scenario === "probe-eperm") throw signalError("EPERM");
          if (scenario === "still-running") return true;
          throw new Error("Unexpected liveness probe in " + scenario);
        }
        if (signal === "SIGTERM") {
          if (scenario.startsWith("relaunch-")) {
            terminated = true;
            if (scenario === "relaunch-removed") rmSync(app, { recursive: true });
            throw signalError("ESRCH");
          }
          if (scenario === "immediate-esrch" || scenario === "forged-at-launch") throw signalError("ESRCH");
          if (scenario === "initial-eperm") throw signalError("EPERM");
          return true;
        }
        throw new Error("Unexpected signal " + signal);
      };
      const originalReaddir = fsp.readdir;
      fsp.readdir = (path, ...args) => {
        if (path === "/Applications" || path === join(root, "Applications")) return Promise.resolve([]);
        throw new Error("Unexpected directory read " + path);
      };
      childProcess.spawn = (command, args) => {
        if (command === "/usr/bin/open") {
          writeFileSync(launchedPath, JSON.stringify(args));
          throw new Error("fixture launch intercepted");
        }
        throw new Error("Unexpected child process " + command);
      };
      let codesignCalls = 0;
      childProcess.spawnSync = (command, args) => {
        if (command === "/bin/ps") {
          if (terminated) return { status: 0, stdout: "1 0 Tue Oct 13 10:00:00 2026 /sbin/launchd\\n", stderr: "" };
          return { status: 0, stdout: pid + " 1 Tue Oct 13 10:00:00 2026 " + executablePath + "\\n", stderr: "" };
        }
        if (command === "/usr/bin/mdfind") return { status: 0, stdout: newerApp ?? "", stderr: "" };
        if (command === "/usr/bin/codesign" && scenario === "forged-at-launch" && ++codesignCalls >= 3) {
          return { status: 3, stdout: "", stderr: "forged before launch" };
        }
        ${codesignMock}
        if (command === "/usr/bin/plutil") {
          const value = JSON.parse(readFileSync(args[5], "utf8"))[args[1]];
          return { status: 0, stdout: value, stderr: "" };
        }
        throw new Error("Unexpected external command " + command);
      };
      globalThis.fetch = () => { throw new Error("Unexpected network"); };
      syncBuiltinESMExports();
      `,
    );
    const runScenario = (scenario: string, env: Record<string, string> = {}) =>
      spawnSync(process.execPath, ["--import", mockPath, runtime, "start", "--restart"], {
        env: {
          ...process.env,
          HOME: root,
          CODEX_DECK_APP_PATH: app,
          SIGNAL_SCENARIO: scenario,
          ...env,
        },
        encoding: "utf8",
        timeout: 20_000,
      });
    const signalsFor = async (scenario: string) =>
      (await readFile(join(root, `signals-${scenario}.log`), "utf8")).trim().split("\n");
    const launched = async (scenario: string) =>
      stat(join(root, `launched-${scenario}.json`)).then(
        () => true,
        () => false,
      );

    for (const scenario of ["immediate-esrch", "delayed-esrch"]) {
      const result = runScenario(scenario);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /fixture launch intercepted/);
      assert.equal(await launched(scenario), true, `${scenario} must allow replacement launch`);
      const signals = await signalsFor(scenario);
      if (scenario === "immediate-esrch") assert.deepEqual(signals, ["4242 SIGTERM"]);
      else assert.ok(signals.filter((line) => line === "4242 0").length >= 3, "delayed probe detects exit");
    }

    const forgedAtLaunch = runScenario("forged-at-launch");
    assert.equal(forgedAtLaunch.status, 1, forgedAtLaunch.stderr);
    assert.match(forgedAtLaunch.stderr, /failed OpenAI signature verification/);
    assert.equal(await launched("forged-at-launch"), false, "tampered bundle must not launch");

    for (const scenario of ["initial-eperm", "probe-eperm"]) {
      const result = runScenario(scenario);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Agent Deck: fixture EPERM/);
      assert.equal(await launched(scenario), false, `${scenario} must prevent replacement launch`);
      const signals = await signalsFor(scenario);
      assert.deepEqual(signals, scenario === "initial-eperm" ? ["4242 SIGTERM"] : ["4242 SIGTERM", "4242 0"]);
    }

    const stillRunning = runScenario("still-running");
    assert.equal(stillRunning.status, 1, stillRunning.stderr);
    assert.match(stillRunning.stderr, /did not exit after SIGTERM; it was not force-killed/);
    assert.equal(await launched("still-running"), false, "timeout must prevent replacement launch");
    const stillRunningSignals = await signalsFor("still-running");
    assert.equal(stillRunningSignals[0], "4242 SIGTERM");
    assert.ok(stillRunningSignals.length > 2);
    assert.ok(
      stillRunningSignals.slice(1).every((line) => line === "4242 0"),
      "only liveness probes follow SIGTERM",
    );

    // A newer installation ranks first once nothing is running; only a vanished bundle may fall back to it.
    const runningApp = join(root, "Running.app");
    const newerApp = join(root, "Newer.app");
    for (const [path, version] of [
      [runningApp, "1.0"],
      [newerApp, "9.0"],
    ] as const) {
      await mkdir(join(path, "Contents/MacOS"), { recursive: true });
      await writeFile(
        join(path, "Contents/Info.plist"),
        JSON.stringify({
          CFBundleIdentifier: "com.openai.codex",
          CFBundleExecutable: "Codex",
          CFBundleShortVersionString: version,
          CFBundleVersion: "100",
        }),
      );
      await writeFile(join(path, "Contents/MacOS/Codex"), "fixture executable");
    }
    for (const [scenario, expected] of [
      ["relaunch-same", runningApp],
      ["relaunch-removed", newerApp],
    ] as const) {
      const result = runScenario(scenario, { CODEX_DECK_APP_PATH: runningApp, NEWER_APP_PATH: newerApp });
      assert.match(result.stderr, /fixture launch intercepted/, scenario);
      const args = JSON.parse(await readFile(join(root, `launched-${scenario}.json`), "utf8")) as string[];
      assert.equal(args[args.indexOf("-a") + 1], expected, scenario);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS launcher atomic state writes clean temporaries on failure and succeed on retry", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-atomic-state-")));
  try {
    const fixtureNode = join(root, ".nvm/versions/node/v24.0.0/bin");
    await mkdir(fixtureNode, { recursive: true });
    await symlink(process.execPath, join(fixtureNode, "node"));
    const fixtureRuntime = join(root, "runtime.mjs");
    await writeMacosRuntime(fixtureRuntime);
    const mockPath = join(root, "mock.mjs");
    await writeFile(
      mockPath,
      `
      import childProcess from "node:child_process";
      import fs from "node:fs";
      import fsp from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      import { basename, join } from "node:path";

      const stateRoot = process.env.FIXTURE_STATE_ROOT;
      const operation = process.env.FAIL_OPERATION;
      const failure = Object.assign(new Error("fixture " + operation + " failure"), { code: "EIO" });
      const targetsLauncherTemporary = (path) =>
        String(path).startsWith(stateRoot + "/") && basename(String(path)).startsWith(".watcher-launch.sh.");

      const originalWriteFile = fsp.writeFile;
      fsp.writeFile = async (file, data, options) => {
        if (operation === "write" && targetsLauncherTemporary(file)) {
          await originalWriteFile(file, "partial fixture", { encoding: "utf8", mode: 0o600, flag: "wx" }).catch(() => {});
          throw failure;
        }
        return originalWriteFile(file, data, options);
      };
      const originalChmod = fsp.chmod;
      fsp.chmod = async (file, mode) => {
        if (operation === "chmod" && targetsLauncherTemporary(file)) throw failure;
        return originalChmod(file, mode);
      };
      const originalRename = fsp.rename;
      fsp.rename = async (from, to) => {
        if (operation === "rename" && targetsLauncherTemporary(from)) throw failure;
        return originalRename(from, to);
      };

      const originalSpawnSync = childProcess.spawnSync;
      childProcess.spawnSync = (command, args, options) => {
        if (command === "/bin/launchctl") {
          if (args[0] === "bootstrap") {
            const launcher = fs.readFileSync(join(stateRoot, "watcher-launch.sh"), "utf8");
            const token = launcher.match(/'([0-9a-f-]{36})'/)?.[1] ?? "";
            const pid = 4242;
            fs.mkdirSync(join(stateRoot, "watcher.lock"), { recursive: true });
            fs.writeFileSync(join(stateRoot, "watcher.lock", "pid"), pid + "\\n");
            fs.appendFileSync(join(stateRoot, "watcher.log"), "[" + pid + "] Watcher started. token=" + token + "\\n");
            return { status: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "print") return { status: 0, stdout: "state = running; pid = 4242", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        }
        return originalSpawnSync(command, args, options);
      };
      syncBuiltinESMExports();
    `,
    );
    const stateRoot = join(root, "Library/Application Support/AgentDeck");
    const launchAgents = join(root, "Library/LaunchAgents");
    const launcherPath = join(stateRoot, "watcher-launch.sh");
    const plistPath = join(launchAgents, "com.xonika9.agent-deck.watcher.plist");
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    await mkdir(launchAgents, { recursive: true });
    const sentinelLauncher = "#!/bin/zsh\necho pre-existing launcher sentinel\n";
    await writeFile(launcherPath, sentinelLauncher, { mode: 0o640 });
    const sentinelMode = (await stat(launcherPath)).mode & 0o777;
    const staleTemp = join(stateRoot, ".watcher-launch.sh.999999.1.tmp");
    const unrelatedTemp = join(stateRoot, ".host.json.sentinel.tmp");
    await writeFile(staleTemp, "pre-existing temporary sentinel\n");
    await writeFile(unrelatedTemp, "unrelated temporary sentinel\n");
    const unexpectedTemporaries = async (operation: string) => {
      const names = await readdir(stateRoot);
      const leftovers = names.filter(
        (name) =>
          name.endsWith(".tmp") && name !== ".watcher-launch.sh.999999.1.tmp" && name !== ".host.json.sentinel.tmp",
      );
      assert.deepEqual(leftovers, [], `${operation} must not leave writer temporary files`);
      assert.equal(await readFile(staleTemp, "utf8"), "pre-existing temporary sentinel\n");
      assert.equal(await readFile(unrelatedTemp, "utf8"), "unrelated temporary sentinel\n");
    };

    for (const operation of ["write", "chmod", "rename"]) {
      const result = spawnSync(process.execPath, ["--import", mockPath, fixtureRuntime, "install"], {
        env: { ...process.env, HOME: root, FIXTURE_STATE_ROOT: stateRoot, FAIL_OPERATION: operation },
        encoding: "utf8",
        timeout: 35_000,
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, new RegExp(`fixture ${operation} failure`), "original error must be preserved");
      assert.equal(await readFile(launcherPath, "utf8"), sentinelLauncher, "destination data must survive");
      assert.equal((await stat(launcherPath)).mode & 0o777, sentinelMode, "existing mode must survive");
      assert.equal(
        await stat(plistPath)
          .then(() => true)
          .catch(() => false),
        false,
        "later atomic writes must not run after an earlier failure",
      );
      await unexpectedTemporaries(operation);
    }

    const retry = spawnSync(process.execPath, ["--import", mockPath, fixtureRuntime, "install"], {
      env: { ...process.env, HOME: root, FIXTURE_STATE_ROOT: stateRoot, FAIL_OPERATION: "" },
      encoding: "utf8",
      timeout: 35_000,
    });
    assert.equal(retry.status, 0, retry.stderr);
    assert.match(retry.stdout, /installed and watcher running/);
    const installedLauncher = await readFile(launcherPath, "utf8");
    assert.match(installedLauncher, /exec "\$node_candidate"/);
    assert.doesNotMatch(installedLauncher, /pre-existing launcher sentinel/);
    assert.equal((await stat(launcherPath)).mode & 0o777, 0o700);
    const plist = await readFile(plistPath, "utf8");
    assert.match(plist, /com\.xonika9\.agent-deck\.watcher/);
    assert.equal((await stat(plistPath)).mode & 0o777, 0o644);
    const host = JSON.parse(await readFile(join(stateRoot, "host.json"), "utf8")) as { hostId?: unknown };
    assert.match(String(host.hostId), /^[0-9a-f-]{36}$/i);
    await unexpectedTemporaries("retry");
  } finally {
    await rm(root, { recursive: true, force: true });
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

test("macOS launcher parses real ps output under a non-English locale", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-locale-ps-")));
  try {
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
    const runtime = join(root, "runtime.mjs");
    await writeMacosRuntime(runtime);
    const mockPath = join(root, "mock.mjs");
    const psLocalesPath = join(root, "ps-locales.json");
    await writeFile(
      mockPath,
      `
      import childProcess from "node:child_process";
      import fs from "node:fs";
      import fsp from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const root = ${JSON.stringify(root)};
      const appPath = ${JSON.stringify(app)};
      const psLocalesPath = ${JSON.stringify(psLocalesPath)};
      const originalSpawnSync = childProcess.spawnSync;
      const originalReaddir = fsp.readdir;
      const psLocales = [];
      fsp.readdir = (path, ...args) => {
        if (path === "/Applications" || path === root + "/Applications") return Promise.resolve([]);
        return originalReaddir(path, ...args);
      };
      childProcess.spawnSync = (command, args, options) => {
        if (command === "/bin/ps") {
          psLocales.push(options?.env?.LC_ALL ?? null);
          fs.writeFileSync(psLocalesPath, JSON.stringify(psLocales));
          return originalSpawnSync(command, args, options);
        }
        if (command === "/usr/bin/mdfind") return { status: 0, stdout: appPath, stderr: "" };
        ${codesignMock}
        if (command === "/usr/bin/plutil") {
          return { status: 0, stdout: JSON.parse(fs.readFileSync(args[5], "utf8"))[args[1]], stderr: "" };
        }
        throw new Error("Unexpected external command: " + command);
      };
      syncBuiltinESMExports();
    `,
    );
    const result = spawnSync(process.execPath, ["--import", mockPath, runtime, "dry-run"], {
      env: {
        ...process.env,
        HOME: root,
        CODEX_DECK_APP_PATH: app,
        LC_ALL: "ru_RU.UTF-8",
        LANG: "ru_RU.UTF-8",
      },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, new RegExp(`Codex app: ${app.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    const psLocales = JSON.parse(await readFile(psLocalesPath, "utf8")) as Array<string | null>;
    assert.ok(psLocales.length > 0, "dry-run must query /bin/ps");
    assert.ok(
      psLocales.every((locale) => locale === "C"),
      `every /bin/ps call must pin LC_ALL=C, saw ${JSON.stringify(psLocales)}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS launcher aborts legacy state migration when T3 connect lock stays active past timeout", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-t3-lock-timeout-")));
  try {
    const fixtureNode = join(root, ".nvm/versions/node/v24.0.0/bin");
    await mkdir(fixtureNode, { recursive: true });
    await symlink(process.execPath, join(fixtureNode, "node"));
    const fixtureRuntime = join(root, "runtime.mjs");
    await writeMacosRuntime(fixtureRuntime);
    const support = join(root, "Library/Application Support");
    const legacy = join(support, "CodexDeck");
    const current = join(support, "AgentDeck");
    await mkdir(legacy, { recursive: true, mode: 0o700 });
    await writeFile(join(legacy, "t3code.json"), '{"token":"legacy-fixture"}\n', { mode: 0o600 });
    await writeFile(join(legacy, "t3code-connect.lock"), JSON.stringify({ pid: process.pid, token: "a".repeat(32) }), {
      mode: 0o600,
    });

    const mockPath = join(root, "mock.mjs");
    const callsPath = join(root, "calls.json");
    await writeFile(callsPath, "[]");
    await writeFile(
      mockPath,
      `
      import childProcess from "node:child_process";
      import { writeFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      let clock = Date.now();
      Date.now = () => clock;
      const realSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (callback, delay, ...rest) => {
        if (delay === 250) {
          return realSetTimeout(() => {
            clock += 5_000;
            callback(...rest);
          }, 0);
        }
        return realSetTimeout(callback, delay, ...rest);
      };
      const originalSpawnSync = childProcess.spawnSync;
      const calls = [];
      childProcess.spawnSync = (command, args, options) => {
        if (command === "/bin/launchctl") {
          calls.push(args);
          writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls));
          return { status: 0, stdout: "", stderr: "" };
        }
        return originalSpawnSync(command, args, options);
      };
      syncBuiltinESMExports();
    `,
    );

    const result = spawnSync(process.execPath, ["--import", mockPath, fixtureRuntime, "install"], {
      env: { ...process.env, HOME: root },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stderr, new RegExp(`The T3 Code connect command \\(PID ${process.pid}\\) did not exit\\.`));
    assert.equal(
      await stat(legacy).then(
        () => true,
        () => false,
      ),
      true,
      "legacy state root must remain untouched on lock timeout",
    );
    assert.equal(await readFile(join(legacy, "t3code.json"), "utf8"), '{"token":"legacy-fixture"}\n');
    assert.equal(
      await stat(current).then(
        () => true,
        () => false,
      ),
      false,
      "new state root must not be created when legacy migration aborts",
    );
    const calls = JSON.parse(await readFile(callsPath, "utf8")) as string[][];
    assert.equal(
      calls.some((args) => args[0] === "bootstrap"),
      false,
      "LaunchAgent must not bootstrap after a failed migration",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS watcher refuses symlink and FIFO watcher.log targets without overwriting or hanging", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-watcher-log-hardening-")));
  try {
    const runtime = join(root, "runtime.mjs");
    await writeMacosRuntime(runtime);
    const mockPath = join(root, "mock.mjs");
    await writeFile(
      mockPath,
      `
      import cp from "node:child_process";
      import fs from "node:fs";
      import fsp from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      let clock = Date.now();
      let polls = 0;
      Date.now = () => clock;
      const realSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (callback, delay, ...rest) => {
        if (delay > 1_000) return realSetTimeout(callback, delay, ...rest);
        return realSetTimeout(() => { clock += delay; callback(...rest); }, 0);
      };
      fsp.readdir = async () => [];
      cp.spawn = () => { throw new Error("Unexpected child process"); };
      cp.spawnSync = (command) => {
        if (command === "/bin/ps") {
          polls++;
          if (polls === 2) return { status: 1, stdout: "", stderr: "transient ps failure" };
          if (polls >= 4) {
            fs.writeFileSync(process.env.RESULT_PATH, JSON.stringify({ polls }));
            process.exit(0);
          }
          return { status: 0, stdout: "1 0 Tue Oct 13 10:00:00 2026 /sbin/launchd\\n", stderr: "" };
        }
        if (command === "/usr/bin/mdfind") return { status: 0, stdout: "", stderr: "" };
        throw new Error("Unexpected external command " + command);
      };
      globalThis.fetch = () => { throw new Error("Unexpected network"); };
      syncBuiltinESMExports();
      `,
    );

    const runWatch = (home: string, resultPath: string) =>
      spawnSync(process.execPath, ["--import", mockPath, runtime, "watch"], {
        env: { ...process.env, HOME: home, CODEX_DECK_APP_PATH: "", RESULT_PATH: resultPath },
        encoding: "utf8",
        timeout: 15_000,
      });

    // Symlink target must not be overwritten or rotated, and the watcher loop must keep running.
    const symlinkHome = join(root, "symlink-home");
    const symlinkState = join(symlinkHome, "Library/Application Support/AgentDeck");
    await mkdir(symlinkState, { recursive: true, mode: 0o700 });
    const sentinel = join(root, "sentinel.txt");
    await writeFile(sentinel, "untouched-sentinel\n");
    const symlinkLog = join(symlinkState, "watcher.log");
    await symlink(sentinel, symlinkLog);
    const symlinkResultPath = join(root, "symlink-result.json");
    const symlinkRun = runWatch(symlinkHome, symlinkResultPath);
    assert.equal(symlinkRun.status, 0, symlinkRun.stderr || symlinkRun.stdout);
    assert.match(symlinkRun.stderr, /Refusing to write to unsafe watcher log/);
    assert.equal(await readFile(sentinel, "utf8"), "untouched-sentinel\n");
    assert.equal((await lstat(symlinkLog)).isSymbolicLink(), true);
    assert.deepEqual(JSON.parse(await readFile(symlinkResultPath, "utf8")), { polls: 4 });

    // FIFO without a reader must return ENXIO immediately instead of hanging.
    const fifoNoReaderHome = join(root, "fifo-no-reader-home");
    const fifoNoReaderState = join(fifoNoReaderHome, "Library/Application Support/AgentDeck");
    await mkdir(fifoNoReaderState, { recursive: true, mode: 0o700 });
    const fifoNoReaderLog = join(fifoNoReaderState, "watcher.log");
    const mkfifo1 = spawnSync("/usr/bin/mkfifo", [fifoNoReaderLog], { encoding: "utf8" });
    assert.equal(mkfifo1.status, 0, mkfifo1.stderr);
    const fifoNoReaderResultPath = join(root, "fifo-no-reader-result.json");
    const fifoNoReaderRun = runWatch(fifoNoReaderHome, fifoNoReaderResultPath);
    assert.equal(fifoNoReaderRun.status, 0, fifoNoReaderRun.stderr || fifoNoReaderRun.stdout);
    assert.match(fifoNoReaderRun.stderr, /Refusing to write to unsafe watcher log/);
    assert.equal((await lstat(fifoNoReaderLog)).isFIFO(), true);
    assert.deepEqual(JSON.parse(await readFile(fifoNoReaderResultPath, "utf8")), { polls: 4 });

    // FIFO with an active reader opens successfully, but fstat must reject it before any write.
    const fifoReaderHome = join(root, "fifo-reader-home");
    const fifoReaderState = join(fifoReaderHome, "Library/Application Support/AgentDeck");
    await mkdir(fifoReaderState, { recursive: true, mode: 0o700 });
    const fifoReaderLog = join(fifoReaderState, "watcher.log");
    const mkfifo2 = spawnSync("/usr/bin/mkfifo", [fifoReaderLog], { encoding: "utf8" });
    assert.equal(mkfifo2.status, 0, mkfifo2.stderr);
    const reader = await open(fifoReaderLog, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const fifoReaderResultPath = join(root, "fifo-reader-result.json");
      const fifoReaderRun = runWatch(fifoReaderHome, fifoReaderResultPath);
      assert.equal(fifoReaderRun.status, 0, fifoReaderRun.stderr || fifoReaderRun.stdout);
      assert.match(fifoReaderRun.stderr, /Refusing to write to unsafe watcher log/);
      assert.equal((await lstat(fifoReaderLog)).isFIFO(), true);
      assert.deepEqual(JSON.parse(await readFile(fifoReaderResultPath, "utf8")), { polls: 4 });
      const probe = Buffer.alloc(64);
      const bytesRead = await reader.read(probe, 0, probe.length, null).then(
        (entry) => entry.bytesRead,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "EAGAIN") return 0;
          throw error;
        },
      );
      assert.equal(bytesRead, 0, "watcher must not write any bytes into an open FIFO");
    } finally {
      await reader.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS launcher runtime staging enforces mode 0700, ignores stale PID temp files, and cleans up on failure", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-runtime-stage-")));
  try {
    const fixtureNode = join(root, ".nvm/versions/node/v24.0.0/bin");
    await mkdir(fixtureNode, { recursive: true });
    await symlink(process.execPath, join(fixtureNode, "node"));
    const fixtureRuntime = join(root, "runtime.mjs");
    await writeMacosRuntime(fixtureRuntime);
    const stateRoot = join(root, "Library/Application Support/AgentDeck");
    const launchAgents = join(root, "Library/LaunchAgents");
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    await mkdir(launchAgents, { recursive: true });
    const runtimePath = join(stateRoot, "agent-deck-macos.mjs");
    const sentinelRuntime = "// existing runtime sentinel\n";
    await writeFile(runtimePath, sentinelRuntime, { mode: 0o700 });
    const staleTarget = join(root, "stale-target.txt");
    await writeFile(staleTarget, "stale-target-untouched\n");

    const mockPath = join(root, "mock.mjs");
    await writeFile(
      mockPath,
      `
      import childProcess from "node:child_process";
      import fs from "node:fs";
      import fsp from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      import { basename, join } from "node:path";

      const stateRoot = process.env.FIXTURE_STATE_ROOT;
      const failStage = process.env.FAIL_STAGE;
      const stageLogPath = process.env.STAGE_LOG_PATH;
      const stageLog = [];
      const saveStageLog = () => fs.writeFileSync(stageLogPath, JSON.stringify(stageLog));
      const isStagedRuntime = (path) =>
        String(path).startsWith(stateRoot + "/") && basename(String(path)).endsWith(".tmp.mjs");

      if (process.env.SEED_PREDICTABLE_TMP === "true") {
        const predictableName = "agent-deck-macos.mjs." + process.pid + ".tmp.mjs";
        fs.symlinkSync(process.env.STALE_TARGET, join(stateRoot, predictableName));
        fs.writeFileSync(process.env.PREDICTABLE_TMP_NAME_PATH, predictableName);
      }

      const originalOpen = fsp.open;
      fsp.open = async (path, flags, mode) => {
        const handle = await originalOpen(path, flags, mode);
        if (isStagedRuntime(path)) {
          const entry = { name: basename(String(path)), flags, mode, closes: 0 };
          stageLog.push(entry);
          saveStageLog();
          const originalClose = handle.close.bind(handle);
          handle.close = async () => {
            entry.closes++;
            saveStageLog();
            return originalClose();
          };
          if (failStage === "write") {
            handle.writeFile = async () => {
              throw Object.assign(new Error("fixture stage write failure"), { code: "EIO" });
            };
          } else if (failStage === "sync") {
            handle.sync = async () => {
              throw Object.assign(new Error("fixture stage sync failure"), { code: "EIO" });
            };
          }
        }
        return handle;
      };

      const originalRename = fsp.rename;
      fsp.rename = async (from, to) => {
        if (failStage === "rename" && isStagedRuntime(from)) {
          throw Object.assign(new Error("fixture stage rename failure"), { code: "EIO" });
        }
        return originalRename(from, to);
      };

      const originalSpawnSync = childProcess.spawnSync;
      childProcess.spawnSync = (command, args, options) => {
        if (command === "/bin/launchctl") {
          if (args[0] === "bootstrap") {
            const launcher = fs.readFileSync(join(stateRoot, "watcher-launch.sh"), "utf8");
            const token = launcher.match(/'([0-9a-f-]{36})'/)?.[1] ?? "";
            const pid = 4242;
            fs.mkdirSync(join(stateRoot, "watcher.lock"), { recursive: true });
            fs.writeFileSync(join(stateRoot, "watcher.lock", "pid"), pid + "\\n");
            fs.appendFileSync(join(stateRoot, "watcher.log"), "[" + pid + "] Watcher started. token=" + token + "\\n");
            return { status: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "print") return { status: 0, stdout: "state = running; pid = 4242", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        }
        return originalSpawnSync(command, args, options);
      };
      syncBuiltinESMExports();
      `,
    );

    const stageLogPath = join(root, "stage-log.json");
    for (const operation of ["write", "sync", "rename"] as const) {
      await writeFile(stageLogPath, "[]");
      const result = spawnSync(process.execPath, ["--import", mockPath, fixtureRuntime, "install"], {
        env: {
          ...process.env,
          HOME: root,
          FIXTURE_STATE_ROOT: stateRoot,
          FAIL_STAGE: operation,
          STAGE_LOG_PATH: stageLogPath,
        },
        encoding: "utf8",
        timeout: 35_000,
      });
      assert.equal(result.status, 1, result.stderr || result.stdout);
      assert.match(result.stderr, new RegExp(`fixture stage ${operation} failure`));
      assert.equal(
        await readFile(runtimePath, "utf8"),
        sentinelRuntime,
        "existing runtime must survive failed staging",
      );
      assert.deepEqual(
        (await readdir(stateRoot)).filter((name) => name.endsWith(".tmp.mjs")),
        [],
        `${operation} failure must not leave .tmp.mjs files behind`,
      );
      const entries = JSON.parse(await readFile(stageLogPath, "utf8")) as Array<{
        name: string;
        mode: number;
        closes: number;
      }>;
      assert.equal(entries.length, 1);
      assert.match(entries[0]!.name, /^agent-deck-macos\.mjs\.\d+\.[0-9a-f-]{36}\.tmp\.mjs$/i);
      assert.equal(entries[0]!.mode, 0o700);
      assert.equal(entries[0]!.closes, 1, `${operation} failure must close the staged handle once`);
    }

    const predictableNamePath = join(root, "predictable-name.txt");
    await writeFile(stageLogPath, "[]");
    const success = spawnSync(process.execPath, ["--import", mockPath, fixtureRuntime, "install"], {
      env: {
        ...process.env,
        HOME: root,
        FIXTURE_STATE_ROOT: stateRoot,
        FAIL_STAGE: "",
        STAGE_LOG_PATH: stageLogPath,
        SEED_PREDICTABLE_TMP: "true",
        STALE_TARGET: staleTarget,
        PREDICTABLE_TMP_NAME_PATH: predictableNamePath,
      },
      encoding: "utf8",
      timeout: 35_000,
    });
    assert.equal(success.status, 0, success.stderr || success.stdout);
    assert.match(success.stdout, /installed and watcher running/);
    assert.equal((await stat(runtimePath)).mode & 0o777, 0o700);
    assert.equal((await readFile(runtimePath)).equals(await readFile(fixtureRuntime)), true);
    assert.equal(await readFile(staleTarget, "utf8"), "stale-target-untouched\n");
    const predictableName = await readFile(predictableNamePath, "utf8");
    assert.equal((await lstat(join(stateRoot, predictableName))).isSymbolicLink(), true);
    assert.deepEqual(
      (await readdir(stateRoot)).filter((name) => name.endsWith(".tmp.mjs")),
      [predictableName],
      "staging must not leave any new .tmp.mjs files behind",
    );
    const successEntries = JSON.parse(await readFile(stageLogPath, "utf8")) as Array<{
      name: string;
      mode: number;
      closes: number;
    }>;
    assert.equal(successEntries.length, 1);
    assert.equal(successEntries[0]!.mode, 0o700);
    assert.equal(successEntries[0]!.closes, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS launcher waits for a stopped current watcher to exit before bootstrapping a replacement", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-watcher-reinstall-")));
  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
  const stopWatcherPid = async (pid: number): Promise<void> => {
    if (!isPidAlive(pid)) return;
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
    const termDeadline = Date.now() + 3_000;
    while (isPidAlive(pid) && Date.now() < termDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (!isPidAlive(pid)) return;
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
    const killDeadline = Date.now() + 2_000;
    while (isPidAlive(pid) && Date.now() < killDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  try {
    const fixtureRuntime = join(root, "runtime.mjs");
    await writeMacosRuntime(fixtureRuntime);

    const oldWatcherSource = `import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [stateRoot, readyPath, exitedPath, mode] = process.argv.slice(2);
const lockDir = join(stateRoot, "watcher.lock");
mkdirSync(lockDir, { recursive: true, mode: 0o700 });
writeFileSync(join(lockDir, "pid"), process.pid + "\\n", { mode: 0o600 });
writeFileSync(readyPath, String(process.pid));

process.on("SIGTERM", () => {
  if (mode === "ignore") return;
  setTimeout(() => {
    rmSync(lockDir, { recursive: true, force: true });
    writeFileSync(exitedPath, "exited");
    process.exit(0);
  }, 350);
});

setInterval(() => {}, 10_000);
`;

    const mockPath = join(root, "mock.mjs");
    await writeFile(
      mockPath,
      `
      import childProcess from "node:child_process";
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";

      if (process.env.CHILD_WATCHER !== "true" && process.env.FAST_TIMEOUT === "true") {
        let clock = Date.now();
        Date.now = () => clock;
        const realSetTimeout = globalThis.setTimeout;
        globalThis.setTimeout = (callback, delay, ...rest) => {
          if (delay === 250) {
            return realSetTimeout(() => {
              clock += 5_000;
              callback(...rest);
            }, 0);
          }
          return realSetTimeout(callback, delay, ...rest);
        };
      }

      let newWatcher;
      process.on("beforeExit", () => {
        if (!newWatcher) return;
        const child = newWatcher;
        newWatcher = undefined;
        child.once("exit", () => {});
        child.ref();
        child.kill("SIGTERM");
      });

      const originalSpawnSync = childProcess.spawnSync;
      const originalSpawn = childProcess.spawn;
      const stateRoot = process.env.FIXTURE_STATE_ROOT;
      const callsPath = process.env.CALLS_PATH;
      const bootstrapStatePath = process.env.BOOTSTRAP_STATE_PATH;
      const oldWatcherPid = Number(process.env.OLD_WATCHER_PID || 0);
      const oldExitedPath = process.env.OLD_EXITED_PATH || "";
      const fixtureRuntime = process.env.FIXTURE_RUNTIME;
      const newWatcherPidPath = process.env.NEW_WATCHER_PID_PATH;
      const calls = [];

      childProcess.spawn = (...args) => {
        if (process.env.CHILD_WATCHER === "true") throw new Error("Fixture blocked external process launch");
        return originalSpawn(...args);
      };
      childProcess.spawnSync = (command, args, options) => {
        if (process.env.CHILD_WATCHER === "true") {
          if (command === "/bin/ps" && args[0] === "-p") return originalSpawnSync(command, args, options);
          return { status: 1, stdout: "", stderr: "Fixture blocked external command" };
        }
        if (command === "/bin/launchctl") {
          calls.push(args);
          fs.writeFileSync(callsPath, JSON.stringify(calls));
          if (args[0] === "bootout" && String(args[1]).endsWith("/com.xonika9.agent-deck.watcher")) {
            if (oldWatcherPid > 0) {
              try {
                process.kill(oldWatcherPid, "SIGTERM");
              } catch {}
            }
            return { status: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "bootstrap") {
            let oldPidAlive = false;
            if (oldWatcherPid > 0) {
              try {
                process.kill(oldWatcherPid, 0);
                oldPidAlive = true;
              } catch (error) {
                oldPidAlive = error?.code !== "ESRCH";
              }
            }
            const oldPsCommand =
              oldWatcherPid > 0
                ? String(
                    originalSpawnSync("/bin/ps", ["-p", String(oldWatcherPid), "-o", "command="], {
                      encoding: "utf8",
                    }).stdout ?? "",
                  ).trim()
                : "";
            fs.writeFileSync(
              bootstrapStatePath,
              JSON.stringify({
                oldPidAlive,
                oldPsCommand,
                oldExited: oldExitedPath ? fs.existsSync(oldExitedPath) : false,
                lockExists: fs.existsSync(join(stateRoot, "watcher.lock")),
                runtimeUpdated: fs
                  .readFileSync(join(stateRoot, "agent-deck-macos.mjs"))
                  .equals(fs.readFileSync(fixtureRuntime)),
              }),
            );
            newWatcher = originalSpawn("/bin/zsh", [join(stateRoot, "watcher-launch.sh")], {
              env: {
                ...process.env,
                CHILD_WATCHER: "true",
                NODE_OPTIONS: "--import=" + JSON.stringify(${JSON.stringify(mockPath)}),
              },
              stdio: "ignore",
            });
            fs.writeFileSync(newWatcherPidPath, String(newWatcher.pid));
            newWatcher.unref();
            return { status: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "print") {
            return {
              status: 0,
              stdout: newWatcher ? "state = running; pid = " + newWatcher.pid : "",
              stderr: "",
            };
          }
          return { status: 0, stdout: "", stderr: "" };
        }
        return originalSpawnSync(command, args, options);
      };
      syncBuiltinESMExports();
      `,
    );

    const withScenarioRoot = async (
      tag: string,
      fn: (ctx: {
        scenarioRoot: string;
        stateRoot: string;
        installedRuntime: string;
        callsPath: string;
        bootstrapStatePath: string;
        spawnedChildren: Set<ReturnType<typeof spawn>>;
        runInstall: (extraEnv: Record<string, string>) => Promise<{
          status: number | null;
          signal: string | null;
          stdout: string;
          stderr: string;
        }>;
        spawnOldWatcher: (mode: "delayed-exit" | "ignore") => Promise<{
          child: ReturnType<typeof spawn>;
          exitedPath: string;
        }>;
      }) => Promise<void>,
    ) => {
      const scenarioRoot = await realpath(await mkdtemp(join(tmpdir(), `codex-watcher-reinstall-${tag}-`)));
      const spawnedChildren = new Set<ReturnType<typeof spawn>>();
      const trackedWatcherPids = new Set<number>();
      const stateRoot = join(scenarioRoot, "Library/Application Support/AgentDeck");
      const launchAgents = join(scenarioRoot, "Library/LaunchAgents");
      const installedRuntime = join(stateRoot, "agent-deck-macos.mjs");
      const callsPath = join(scenarioRoot, "calls.json");
      const bootstrapStatePath = join(scenarioRoot, "bootstrap-state.json");
      const newWatcherPidPath = join(scenarioRoot, "new-watcher.pid");
      const readTrackedWatcherPid = async (): Promise<number | null> => {
        const pid = Number((await readFile(newWatcherPidPath, "utf8").catch(() => "")).trim());
        if (!Number.isInteger(pid) || pid <= 0) return null;
        trackedWatcherPids.add(pid);
        return pid;
      };
      const runInstall = async (extraEnv: Record<string, string>) => {
        await writeFile(callsPath, "[]");
        await rm(bootstrapStatePath, { force: true });
        await rm(newWatcherPidPath, { force: true });
        const child = spawn(process.execPath, ["--import", mockPath, fixtureRuntime, "install"], {
          env: {
            ...process.env,
            HOME: scenarioRoot,
            FIXTURE_STATE_ROOT: stateRoot,
            CALLS_PATH: callsPath,
            BOOTSTRAP_STATE_PATH: bootstrapStatePath,
            FIXTURE_RUNTIME: fixtureRuntime,
            NEW_WATCHER_PID_PATH: newWatcherPidPath,
            ...extraEnv,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        spawnedChildren.add(child);
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
        try {
          const { code, signal } = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
            child.once("close", (code, signal) => resolve({ code, signal }));
          });
          return { status: code, signal, stdout, stderr };
        } finally {
          clearTimeout(timer);
          spawnedChildren.delete(child);
          const watcherPid = await readTrackedWatcherPid();
          if (watcherPid !== null) {
            await stopWatcherPid(watcherPid);
            if (!isPidAlive(watcherPid)) trackedWatcherPids.delete(watcherPid);
          }
          await rm(join(stateRoot, "watcher.lock"), { recursive: true, force: true });
        }
      };
      const spawnOldWatcher = async (mode: "delayed-exit" | "ignore") => {
        await writeFile(installedRuntime, oldWatcherSource, { mode: 0o700 });
        const readyPath = join(scenarioRoot, `old-ready-${tag}`);
        const exitedPath = join(scenarioRoot, `old-exited-${tag}`);
        const child = spawn(process.execPath, [installedRuntime, stateRoot, readyPath, exitedPath, mode], {
          stdio: "ignore",
        });
        spawnedChildren.add(child);
        const deadline = Date.now() + 10_000;
        while (
          !(await stat(readyPath).then(
            () => true,
            () => false,
          ))
        ) {
          if (child.exitCode !== null) throw new Error(`old watcher exited early with code ${child.exitCode}`);
          if (Date.now() >= deadline) throw new Error("old watcher did not create watcher.lock in time");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return { child, exitedPath };
      };
      try {
        const fixtureNode = join(scenarioRoot, ".nvm/versions/node/v24.0.0/bin");
        await mkdir(fixtureNode, { recursive: true });
        await symlink(process.execPath, join(fixtureNode, "node"));
        await mkdir(stateRoot, { recursive: true, mode: 0o700 });
        await mkdir(launchAgents, { recursive: true });
        await fn({
          scenarioRoot,
          stateRoot,
          installedRuntime,
          callsPath,
          bootstrapStatePath,
          spawnedChildren,
          runInstall,
          spawnOldWatcher,
        });
      } finally {
        for (const child of spawnedChildren) {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
            await once(child, "exit", { signal: AbortSignal.timeout(2_000) }).catch(() => {});
          }
        }
        await readTrackedWatcherPid();
        for (const pid of trackedWatcherPids) {
          await stopWatcherPid(pid);
        }
        await rm(scenarioRoot, { recursive: true, force: true });
      }
    };

    const oldLockTime = new Date(Date.now() - 60_000);
    await awaitAllSettled([
      // 1. Old current watcher takes ~350 ms after launchctl bootout to release watcher.lock and exit.
      withScenarioRoot("delayed", async ({ bootstrapStatePath, spawnedChildren, runInstall, spawnOldWatcher }) => {
        const delayed = await spawnOldWatcher("delayed-exit");
        const delayedResult = await runInstall({
          OLD_WATCHER_PID: String(delayed.child.pid),
          OLD_EXITED_PATH: delayed.exitedPath,
        });
        assert.equal(delayedResult.status, 0, delayedResult.stderr || delayedResult.stdout);
        assert.match(delayedResult.stdout, /LaunchAgent installed and watcher running/);
        if (delayed.child.exitCode === null) {
          await once(delayed.child, "exit", { signal: AbortSignal.timeout(5_000) });
        }
        assert.equal(delayed.child.exitCode, 0, "old watcher must have exited cleanly");
        spawnedChildren.delete(delayed.child);
        const bootstrapState = JSON.parse(await readFile(bootstrapStatePath, "utf8")) as {
          oldPidAlive: boolean;
          oldPsCommand: string;
          oldExited: boolean;
          lockExists: boolean;
          runtimeUpdated: boolean;
        };
        assert.equal(
          bootstrapState.oldExited,
          true,
          "install must wait for delayed old watcher shutdown before bootstrap",
        );
        assert.equal(bootstrapState.oldPidAlive, false, "old watcher PID must be gone before launchctl bootstrap");
        assert.equal(
          bootstrapState.oldPsCommand.includes("agent-deck-macos.mjs"),
          false,
          "ps must no longer report the old watcher before launchctl bootstrap",
        );
        assert.equal(bootstrapState.lockExists, false, "old watcher.lock must be released before launchctl bootstrap");
        assert.equal(bootstrapState.runtimeUpdated, true, "new runtime must be staged before launchctl bootstrap");
      }),
      // 2. Corrupt lock must not stall or block reinstall.
      withScenarioRoot("corrupt", async ({ stateRoot, runInstall }) => {
        await mkdir(join(stateRoot, "watcher.lock"), { recursive: true, mode: 0o700 });
        await writeFile(join(stateRoot, "watcher.lock/pid"), "not-a-pid\n", { mode: 0o600 });
        await utimes(join(stateRoot, "watcher.lock"), oldLockTime, oldLockTime);
        const corruptResult = await runInstall({});
        assert.equal(corruptResult.status, 0, corruptResult.stderr || corruptResult.stdout);
        assert.match(corruptResult.stdout, /LaunchAgent installed and watcher running/);
      }),
      // 3. Unrelated live PID (PID reuse) must not stall or block reinstall.
      withScenarioRoot("unrelated", async ({ stateRoot, spawnedChildren, runInstall }) => {
        const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 10_000)"], { stdio: "ignore" });
        spawnedChildren.add(unrelated);
        try {
          assert.ok(unrelated.pid);
          await mkdir(join(stateRoot, "watcher.lock"), { recursive: true, mode: 0o700 });
          await writeFile(join(stateRoot, "watcher.lock/pid"), `${unrelated.pid}\n`, { mode: 0o600 });
          await utimes(join(stateRoot, "watcher.lock"), oldLockTime, oldLockTime);
          const unrelatedResult = await runInstall({});
          assert.equal(unrelatedResult.status, 0, unrelatedResult.stderr || unrelatedResult.stdout);
          assert.match(unrelatedResult.stdout, /LaunchAgent installed and watcher running/);
        } finally {
          unrelated.kill("SIGKILL");
          await once(unrelated, "exit").catch(() => {});
          spawnedChildren.delete(unrelated);
        }
      }),
      // 4. A stuck current watcher that ignores SIGTERM aborts install after the bounded timeout before staging/bootstrap.
      withScenarioRoot(
        "stuck",
        async ({ installedRuntime, callsPath, spawnedChildren, runInstall, spawnOldWatcher }) => {
          const stuck = await spawnOldWatcher("ignore");
          try {
            const stuckResult = await runInstall({
              OLD_WATCHER_PID: String(stuck.child.pid),
              OLD_EXITED_PATH: stuck.exitedPath,
              FAST_TIMEOUT: "true",
            });
            assert.equal(stuckResult.status, 1, stuckResult.stderr || stuckResult.stdout);
            assert.match(
              stuckResult.stderr,
              new RegExp(`The old watcher \\(PID ${stuck.child.pid}\\) did not exit\\.`),
            );
            const calls = JSON.parse(await readFile(callsPath, "utf8")) as string[][];
            assert.equal(
              calls.some((args) => args[0] === "bootstrap"),
              false,
              "launchctl bootstrap must not run when the old watcher fails to exit",
            );
            assert.equal(
              await readFile(installedRuntime, "utf8"),
              oldWatcherSource,
              "existing runtime must remain untouched when waiting for old watcher exit times out",
            );
          } finally {
            stuck.child.kill("SIGKILL");
            await once(stuck.child, "exit").catch(() => {});
            spawnedChildren.delete(stuck.child);
          }
        },
      ),
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS watcher caches bundle discovery across steady ticks and re-verifies on generation change", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-watcher-cache-")));
  const httpServer = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/json/version") {
      response.end("{}");
      return;
    }
    if (request.url === "/json/list") {
      response.end(
        JSON.stringify([
          {
            type: "page",
            url: "app://-/index.html",
            webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/1`,
          },
        ]),
      );
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (socket) => {
    let evaluations = 0;
    socket.on("message", (raw) => {
      const { id } = JSON.parse(String(raw)) as { id: number };
      evaluations++;
      const value = evaluations === 2 ? { slots: [{}, {}, {}, {}, {}, {}] } : { ready: true };
      socket.send(JSON.stringify({ id, result: { result: { value } } }));
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const wsPort = (httpServer.address() as AddressInfo).port;

  try {
    const makeApp = async (name: string, version: string, forged = false) => {
      const appPath = join(root, name);
      await mkdir(join(appPath, "Contents", "MacOS"), { recursive: true });
      await writeFile(
        join(appPath, "Contents", "Info.plist"),
        JSON.stringify({
          CFBundleIdentifier: "com.openai.codex",
          CFBundleExecutable: "Codex",
          CFBundleShortVersionString: version,
          CFBundleVersion: "100",
        }),
      );
      await writeFile(join(appPath, "Contents", "MacOS", "Codex"), "fixture executable");
      if (forged) await writeFile(join(appPath, "forged"), "unsigned");
      return appPath;
    };

    const app1 = await makeApp("Codex.app", "26.1.0");
    const forgedApp = await makeApp("ForgedCodex.app", "26.2.0", true);
    const app2 = await makeApp("CodexNew.app", "26.3.0");
    const runtime = join(root, "runtime.mjs");
    await writeMacosRuntime(runtime);

    const home = join(root, "home");
    const stateRoot = join(home, "Library/Application Support/AgentDeck");
    await mkdir(stateRoot, { recursive: true });
    const summaryPath = join(root, "summary.json");
    const mockPath = join(root, "mock.mjs");

    await writeFile(
      mockPath,
      `
      import cp from "node:child_process";
      import fs from "node:fs";
      import fsp from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";

      const app1 = ${JSON.stringify(app1)};
      const forgedApp = ${JSON.stringify(forgedApp)};
      const app2 = ${JSON.stringify(app2)};
      const wsPort = ${wsPort};
      const summaryPath = ${JSON.stringify(summaryPath)};

      const origReaddir = fsp.readdir;
      const origRename = fsp.rename;
      const origSetTimeout = globalThis.setTimeout;

      let tick = 0;
      const counts = {
        psAll: 0,
        psPid: 0,
        mdfind: 0,
        readdirApps: 0,
        codesign: [],
        watcherStateWrites: 0,
        bridgeWrites: 0,
      };
      const checkpoints = {};

      fsp.readdir = (path, ...args) => {
        if (path === "/Applications" || String(path).endsWith("/Applications")) {
          counts.readdirApps++;
          return Promise.resolve([]);
        }
        return origReaddir(path, ...args);
      };
      fsp.rename = async (from, to) => {
        if (String(to).endsWith("/watcher-state.json")) counts.watcherStateWrites++;
        if (String(to).endsWith("/codex-micro-bridge.json")) counts.bridgeWrites++;
        return origRename(from, to);
      };

      const currentProcess = () => {
        if (tick <= 3) return { pid: 4242, app: app1 };
        if (tick <= 6) return null;
        if (tick === 7) return { pid: 4848, app: forgedApp };
        return { pid: 5353, app: app2 };
      };

      const processLine = (entry) =>
        entry.pid +
        " 1 Tue Oct 13 10:00:00 2026 " +
        entry.app +
        "/Contents/MacOS/Codex --remote-debugging-address=127.0.0.1 --remote-debugging-port=" +
        wsPort;

      cp.spawn = () => { throw new Error("Unexpected spawn"); };
      cp.spawnSync = (command, args = []) => {
        if (command === "/bin/ps") {
          const active = currentProcess();
          if (args[0] === "-p") {
            counts.psPid++;
            if (active && String(active.pid) === args[1]) {
              return { status: 0, stdout: processLine(active) + "\\n", stderr: "" };
            }
            return { status: 1, stdout: "", stderr: "" };
          }
          counts.psAll++;
          const extra = active ? processLine(active) + "\\n" : "";
          return { status: 0, stdout: "1 0 Tue Oct 13 10:00:00 2026 /sbin/launchd\\n" + extra, stderr: "" };
        }
        if (command === "/usr/bin/mdfind") {
          counts.mdfind++;
          return { status: 0, stdout: app1 + "\\n", stderr: "" };
        }
        if (command === "/usr/bin/codesign") {
          counts.codesign.push(args[4]);
          ${codesignMock}
        }
        if (command === "/usr/bin/plutil") {
          return { status: 0, stdout: JSON.parse(fs.readFileSync(args[5], "utf8"))[args[1]], stderr: "" };
        }
        if (command === "/usr/sbin/scutil") return { status: 0, stdout: "CacheMac\\n", stderr: "" };
        throw new Error("Unexpected command: " + command);
      };

      globalThis.setTimeout = (cb, delay, ...rest) => {
        if (delay === 1000) {
          checkpoints["tick" + tick] = {
            ...counts,
            codesign: [...counts.codesign],
          };
          tick++;
          if (tick > 9) {
            fs.writeFileSync(summaryPath, JSON.stringify({ checkpoints }));
            process.exit(0);
          }
          return origSetTimeout(() => cb(...rest), 0);
        }
        return origSetTimeout(cb, delay, ...rest);
      };
      syncBuiltinESMExports();
      `,
    );

    const result = await runNodeAsync(["--import", mockPath, runtime, "watch"], {
      env: { ...process.env, HOME: home, CODEX_DECK_APP_PATH: "" },
      timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const { checkpoints } = JSON.parse(await readFile(summaryPath, "utf8")) as {
      checkpoints: Record<
        string,
        {
          psAll: number;
          psPid: number;
          mdfind: number;
          readdirApps: number;
          codesign: string[];
          watcherStateWrites: number;
          bridgeWrites: number;
        }
      >;
    };

    // Ticks 1..3 keep the same running process generation: no mdfind, no Applications scan, no full ps, no rewrites.
    assert.equal(checkpoints.tick0!.mdfind, 1);
    assert.equal(checkpoints.tick3!.mdfind, 1, "steady running ticks must not repeat mdfind");
    assert.equal(checkpoints.tick3!.psAll, 1, "steady running ticks must not repeat full ps");
    assert.equal(checkpoints.tick3!.psPid, 3, "steady running ticks must probe only the tracked PID");
    assert.equal(
      checkpoints.tick3!.readdirApps,
      checkpoints.tick0!.readdirApps,
      "steady running ticks must not re-scan Applications directories",
    );
    assert.equal(
      checkpoints.tick3!.watcherStateWrites,
      checkpoints.tick0!.watcherStateWrites,
      "steady running ticks must not rewrite unchanged watcher-state.json",
    );
    assert.equal(
      checkpoints.tick3!.bridgeWrites,
      checkpoints.tick0!.bridgeWrites,
      "steady running ticks must not rewrite unchanged codex-micro-bridge.json",
    );

    // Tick 4 detects process exit via cache miss; ticks 5..6 stay closed without repeating mdfind or Applications scans.
    assert.equal(checkpoints.tick4!.mdfind, 2, "process exit invalidates the cache and rediscovers once");
    assert.equal(checkpoints.tick6!.mdfind, 2, "steady closed ticks must not repeat mdfind");
    assert.equal(
      checkpoints.tick6!.readdirApps,
      checkpoints.tick4!.readdirApps,
      "steady closed ticks must not re-scan Applications directories",
    );

    // Tick 7 rejects the forged replacement bundle after codesign verification.
    assert.ok(checkpoints.tick7!.codesign.includes(forgedApp), "forged running replacement must be signature-checked");
    assert.equal(
      checkpoints.tick7!.bridgeWrites,
      checkpoints.tick0!.bridgeWrites,
      "forged replacement bundle must never be adopted into bridge state",
    );

    // Tick 8 adopts the signed replacement bundle immediately and tick 9 stays cached on PID 5353.
    assert.ok(checkpoints.tick8!.codesign.includes(app2), "signed replacement bundle must be signature-checked");
    assert.ok(checkpoints.tick8!.bridgeWrites > checkpoints.tick7!.bridgeWrites, "signed replacement updates bridge");
    assert.equal(checkpoints.tick9!.mdfind, checkpoints.tick8!.mdfind, "replacement stays cached across steady ticks");
    assert.equal(checkpoints.tick9!.psPid, checkpoints.tick8!.psPid + 1);

    const bridge = JSON.parse(await readFile(join(stateRoot, "codex-micro-bridge.json"), "utf8")) as {
      codexVersion: string;
      port: number;
    };
    assert.equal(bridge.codexVersion, "26.3.0");
    assert.equal(bridge.port, wsPort);
  } finally {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
