import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { crc32 } from "node:zlib";
import { parseArguments, runPrepareRelease, stageReleaseDirectory } from "../scripts/prepare-release.mjs";

const VERSION = "26.12.8.2";
const UUID = "com.xonika9.codex-deck";

async function releaseRoot(version = VERSION) {
  const root = await mkdtemp(join(tmpdir(), "deck-prepare-release-"));
  await mkdir(join(root, "static"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ version }));
  await writeFile(join(root, "package-lock.json"), JSON.stringify({ version, packages: { "": { version } } }));
  await writeFile(join(root, "static", "manifest.json"), JSON.stringify({ UUID, Version: version }));
  return root;
}

test("release argument parsing accepts flags, environment defaults and rejects malformed input", () => {
  assert.deepEqual(parseArguments([], {}), { version: null, macArchive: null, nextVersion: false });
  assert.deepEqual(parseArguments([], { CODEX_DECK_RELEASE_VERSION: " 26.12.8.2 " }), {
    version: "26.12.8.2",
    macArchive: null,
    nextVersion: false,
  });
  assert.deepEqual(parseArguments(["--next-version"], {}), {
    version: null,
    macArchive: null,
    nextVersion: true,
  });
  assert.deepEqual(parseArguments(["--version", " 26.12.8.2 ", "--mac-archive", "launcher.zip"], {}), {
    version: "26.12.8.2",
    macArchive: resolve("launcher.zip"),
    nextVersion: false,
  });
  assert.deepEqual(parseArguments(["--mac-archive", "/tmp/launcher.zip", "--version", "26.12.8.2"], {}), {
    version: "26.12.8.2",
    macArchive: resolve("/tmp/launcher.zip"),
    nextVersion: false,
  });

  assert.throws(() => parseArguments(["--version"], {}), /Missing value for --version/u);
  assert.throws(() => parseArguments(["--version", "--next-version"], {}), /Missing value for --version/u);
  assert.throws(() => parseArguments(["--mac-archive"], {}), /Missing value for --mac-archive/u);
  assert.throws(() => parseArguments(["--mac-archive", "--version", VERSION], {}), /Missing value for --mac-archive/u);
  assert.throws(() => parseArguments(["--unknown"], {}), /Unknown release option: --unknown/u);
});

test("release preparation prints the next version from git tags", async () => {
  const now = new Date();
  const year = String(now.getUTCFullYear()).slice(-2);
  const month = now.getUTCMonth() + 1;
  const day = now.getUTCDate();
  const tag = `v${year}.${month}.${day}.4`;
  const calls: Array<[string, string[], Record<string, unknown>]> = [];
  const logs: string[] = [];
  const result = await runPrepareRelease({
    argv: ["--next-version"],
    env: {},
    capture: (command, args, options) => {
      calls.push([command, args, options ?? {}]);
      return `${tag}\nv2.2.2\n`;
    },
    log: (message) => logs.push(message),
  });
  assert.deepEqual(calls, [["git", ["tag", "--list", "v[0-9]*"], {}]]);
  const expected = `${year}.${month}.${day}.5`;
  assert.deepEqual(result, { kind: "next-version", version: expected });
  assert.deepEqual(logs, [expected]);
});

test("release preparation runs npm checks before packaging artifacts in order", async () => {
  const root = await releaseRoot();
  try {
    const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
    const logs: string[] = [];
    const windowsArchive = join(root, "outputs", `agent-deck-launcher-windows-v${VERSION}.zip`);
    const macArchive = join(root, "outputs", `agent-deck-launcher-macos-v${VERSION}.zip`);
    const result = await runPrepareRelease({
      argv: [],
      env: {},
      platform: "darwin",
      root,
      run: (command, args, options = {}) => {
        calls.push({ command, args, options });
      },
      stage: async (options) => {
        assert.equal(options.destination, join(root, "outputs", `release-v${VERSION}`));
        assert.equal(options.pluginName, `${UUID}.streamDeckPlugin`);
        assert.equal(options.pluginSource, join(root, `${UUID}.streamDeckPlugin`));
        assert.equal(options.windowsArchiveName, `agent-deck-launcher-windows-v${VERSION}.zip`);
        assert.equal(options.macArchiveName, `agent-deck-launcher-macos-v${VERSION}.zip`);
        assert.equal(options.suppliedMacArchive, null);
        await options.packageWindows(windowsArchive);
        assert.equal(await options.packageMac(macArchive), true);
        return options.destination;
      },
      log: (message) => logs.push(message),
    });

    assert.deepEqual(
      calls.map(({ command, args }) => [command, args]),
      [
        ["npm", ["run", "lint"]],
        ["npm", ["run", "check:boundaries"]],
        ["npm", ["run", "check"]],
        ["npm", ["test"]],
        ["npm", ["run", "validate"]],
        ["npm", ["run", "pack"]],
        ["zip", ["-q", "-r", "-X", windowsArchive, "agent-deck-launcher"]],
        ["zsh", [join(root, "scripts", "package-macos-release.sh"), macArchive]],
      ],
    );
    assert.ok(calls.slice(0, 6).every((call) => call.options.shell === false));
    assert.deepEqual(calls[6]?.options, { cwd: join(root, "release") });
    const output = join(root, "outputs", `release-v${VERSION}`);
    assert.deepEqual(result, { kind: "release", version: VERSION, output });
    assert.deepEqual(logs, [`Release candidate prepared at: ${output}`]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release preparation uses npm.cmd with a shell on Windows and npm elsewhere", async () => {
  for (const [platform, npm] of [
    ["win32", "npm.cmd"],
    ["linux", "npm"],
  ] as const) {
    const root = await releaseRoot();
    try {
      const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
      await runPrepareRelease({
        argv: [],
        env: {},
        platform,
        root,
        run: (command, args, options = {}) => {
          calls.push({ command, args, options });
        },
        stage: async (options) => {
          await options.packageWindows(join(options.destination, options.windowsArchiveName));
          await options.packageMac(join(options.destination, options.macArchiveName));
          return options.destination;
        },
        log: () => {},
      });
      const npmCalls = calls.filter((call) => call.command === npm);
      assert.equal(npmCalls.length, 6, platform);
      assert.ok(
        calls.slice(0, 6).every((call) => call.command === npm && call.options.shell === (platform === "win32")),
      );
      if (platform === "win32") {
        const powershell = calls[6];
        assert.equal(powershell?.command, "powershell");
        assert.ok(powershell?.args.includes(join(root, "scripts", "package-windows-release.ps1")));
        assert.equal(calls.length, 7, "macOS packaging is skipped on Windows");
      } else {
        assert.equal(calls[6]?.command, "zip");
        assert.equal(calls.length, 7, "macOS packaging is skipped outside macOS");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("release preparation names artifacts from the validated version and forwards a supplied macOS archive", async () => {
  const root = await releaseRoot();
  try {
    let staged: Record<string, unknown> | undefined;
    const result = await runPrepareRelease({
      argv: ["--mac-archive", "launcher.zip"],
      env: {},
      platform: "linux",
      root,
      run: () => {},
      stage: async (options) => {
        staged = options as unknown as Record<string, unknown>;
        return options.destination;
      },
      log: () => {},
    });
    const output = join(root, "outputs", `release-v${VERSION}`);
    assert.equal(staged?.destination, output);
    assert.equal(staged?.pluginName, `${UUID}.streamDeckPlugin`);
    assert.equal(staged?.windowsArchiveName, `agent-deck-launcher-windows-v${VERSION}.zip`);
    assert.equal(staged?.macArchiveName, `agent-deck-launcher-macos-v${VERSION}.zip`);
    assert.equal(staged?.suppliedMacArchive, resolve("launcher.zip"));
    assert.deepEqual(result, { kind: "release", version: VERSION, output });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function buildZip(
  entries: Array<[string, string, number]>,
  eocdOverrides: { disk?: number; centralDisk?: number; diskEntries?: number } = {},
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  for (const [name, value, mode] of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const contents = Buffer.from(value, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(contents), 14);
    local.writeUInt32LE(contents.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, contents);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc32(contents), 16);
    central.writeUInt32LE(contents.length, 20);
    central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, nameBytes);
    localOffset += local.length + nameBytes.length + contents.length;
  }
  const centralSize = centralParts.reduce((size, part) => size + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(eocdOverrides.disk ?? 0, 4);
  end.writeUInt16LE(eocdOverrides.centralDisk ?? 0, 6);
  end.writeUInt16LE(eocdOverrides.diskEntries ?? entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

const VALID_MAC_ENTRIES: Array<[string, string, number]> = [
  ["agent-deck-launcher-macos/agent-deck-macos.mjs", "export {};\n", 0o100644],
  ["agent-deck-launcher-macos/start-agent-deck.sh", "#!/bin/sh\n", 0o100755],
  ["agent-deck-launcher-macos/Start Agent Deck.command", "#!/bin/sh\n", 0o100755],
];

test("release staging validates valid macOS launcher archives and rejects multi-disk and oversized archives", async () => {
  const root = await mkdtemp(join(tmpdir(), "deck-prepare-mac-zip-"));
  try {
    const pluginSource = join(root, `${UUID}.streamDeckPlugin`);
    await writeFile(pluginSource, buildZip([["plugin/manifest.json", '{"Name":"Public"}\n', 0o100644]]));
    const macArchiveName = `agent-deck-launcher-macos-v${VERSION}.zip`;
    const baseOptions = {
      pluginSource,
      pluginName: `${UUID}.streamDeckPlugin`,
      windowsArchiveName: `agent-deck-launcher-windows-v${VERSION}.zip`,
      macArchiveName,
      packageWindows: async (outputPath: string) => {
        await writeFile(outputPath, buildZip([["launcher/run.cmd", "@echo off\n", 0o100644]]));
      },
      finalize: async () => {},
      warn: () => {},
    };

    const validDestination = join(root, "outputs", "valid");
    await stageReleaseDirectory({
      ...baseOptions,
      destination: validDestination,
      packageMac: async (outputPath) => {
        await writeFile(outputPath, buildZip(VALID_MAC_ENTRIES));
        return true;
      },
    });

    for (const [label, override] of [
      ["non-zero disk", { disk: 1 }],
      ["non-zero central directory disk", { centralDisk: 1 }],
      ["mismatched disk entry count", { diskEntries: VALID_MAC_ENTRIES.length - 1 }],
    ] as const) {
      await assert.rejects(
        stageReleaseDirectory({
          ...baseOptions,
          destination: join(root, "outputs", "multi-disk"),
          packageMac: async (outputPath) => {
            await writeFile(outputPath, buildZip(VALID_MAC_ENTRIES, override));
            return true;
          },
        }),
        /macOS launcher archive .* is unreadable: .*ZIP end-of-central-directory record not found/u,
        label,
      );
    }

    await assert.rejects(
      stageReleaseDirectory({
        ...baseOptions,
        destination: join(root, "outputs", "oversized"),
        packageMac: async (outputPath) => {
          const handle = await open(outputPath, "w");
          try {
            await handle.truncate(512 * 1024 * 1024 + 1);
          } finally {
            await handle.close();
          }
          return true;
        },
      }),
      /macOS launcher archive .* is unreadable: .*archive exceeds 536870912 bytes/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
