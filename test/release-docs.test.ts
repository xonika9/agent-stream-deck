import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, cp, mkdir, mkdtemp, readdir, readFile, rename as renamePath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { finalizeReleaseDirectory } from "../scripts/finalize-release.mjs";
import { stageReleaseDirectory } from "../scripts/prepare-release.mjs";
import { manifestVersionForPackage } from "../scripts/release-version.mjs";

const execFileAsync = promisify(execFile);

async function text(path: string): Promise<string> {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

const releasePluginName = "com.xonika9.codex-deck.streamDeckPlugin";
const releaseWindowsArchive = "agent-deck-launcher-windows-v26.12.8.2.zip";
const releaseMacArchive = "agent-deck-launcher-macos-v26.12.8.2.zip";
const auditScript = fileURLToPath(new URL("../scripts/audit-release.mjs", import.meta.url));

async function fileHashes(directory: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const name of (await readdir(directory)).sort()) {
    hashes[name] = createHash("sha256")
      .update(await readFile(join(directory, name)))
      .digest("hex");
  }
  return hashes;
}

type ZipEntry = { name: string; value: string; mode?: number };

function storedZip(...entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let localOffset = 0;
  for (const { name, value, mode = 0 } of entries) {
    const nameBytes = Buffer.from(name);
    const contents = Buffer.from(value);
    const crc = crc32(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(contents.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(contents.length, 20);
    central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(localOffset, 42);
    locals.push(local, nameBytes, contents);
    centrals.push(central, nameBytes);
    localOffset += local.length + nameBytes.length + contents.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(centrals).length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function macLauncherEntries(label: string): ZipEntry[] {
  return [
    { name: "agent-deck-launcher-macos/agent-deck-macos.mjs", value: `// ${label}\n`, mode: 0o100644 },
    { name: "agent-deck-launcher-macos/start-agent-deck.sh", value: "#!/bin/zsh\n", mode: 0o100755 },
    { name: "agent-deck-launcher-macos/Start Agent Deck.command", value: "#!/bin/zsh\n", mode: 0o100755 },
  ];
}

async function createReleaseFixture() {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-stage-"));
  const outputs = join(root, "outputs");
  const destination = join(outputs, "release-v26.12.8.2");
  const sourceDirectory = join(root, "source");
  await mkdir(destination, { recursive: true });
  await mkdir(sourceDirectory, { recursive: true });
  const archives = {
    plugin: storedZip({ name: "plugin/manifest.json", value: '{"Name":"New"}\n' }),
    windows: storedZip({ name: "windows/README.txt", value: "new windows\n" }),
    mac: storedZip(...macLauncherEntries("new mac")),
    suppliedMac: storedZip(...macLauncherEntries("previous mac")),
  };
  const pluginSource = join(sourceDirectory, releasePluginName);
  await writeFile(pluginSource, archives.plugin);
  await writeFile(
    join(destination, releasePluginName),
    storedZip({ name: "plugin/manifest.json", value: '{"Name":"Old"}\n' }),
  );
  await writeFile(
    join(destination, releaseWindowsArchive),
    storedZip({ name: "windows/README.txt", value: "old windows\n" }),
  );
  await writeFile(join(destination, releaseMacArchive), archives.suppliedMac);
  await writeFile(join(destination, "stale.txt"), "stale\n", "utf8");
  await writeFile(join(destination, "SHA256SUMS.txt"), "previous checksums\n", "utf8");
  return {
    root,
    outputs,
    destination,
    archives,
    options: {
      destination,
      pluginSource,
      pluginName: releasePluginName,
      windowsArchiveName: releaseWindowsArchive,
      macArchiveName: releaseMacArchive,
    },
  };
}

function archivePackager(contents: Buffer) {
  return async (path: string) => {
    await writeFile(path, contents);
  };
}

function macArchivePackager(contents: Buffer) {
  return async (path: string) => {
    await writeFile(path, contents);
    return true;
  };
}

test("current project docs preserve inspiration credit and independent implementation wording", async () => {
  const readme = await text("README.md");
  assert.match(readme, /Shikhar \(@xikhar\)/);
  assert.match(readme, /https:\/\/x\.com\/xikhar/);
  assert.match(readme, /independent implementation/i);
});

test("release finalization writes LF checksums for every artifact before auditing the directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-finalize-"));
  try {
    await writeFile(join(root, "b-release-notes.txt"), "plugin\n", "utf8");
    await writeFile(join(root, "a-install-guide.txt"), "launcher\n", "utf8");
    await finalizeReleaseDirectory(root, { stdio: "pipe" });
    const sha = (value: string) => createHash("sha256").update(value).digest("hex");
    assert.equal(
      await readFile(join(root, "SHA256SUMS.txt"), "utf8"),
      `${sha("launcher\n")}  a-install-guide.txt\n${sha("plugin\n")}  b-release-notes.txt\n`,
    );

    await writeFile(join(root, "watcher-state.json"), "{}\n", "utf8");
    await rm(join(root, "SHA256SUMS.txt"));
    await assert.rejects(finalizeReleaseDirectory(root, { stdio: "pipe" }), (error: { stderr?: Buffer }) =>
      /watcher-state\.json: private runtime state must not be packaged/.test(String(error.stderr)),
    );
    assert.match(
      await readFile(join(root, "SHA256SUMS.txt"), "utf8"),
      /watcher-state\.json\n$/,
      "checksums precede the audit",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release staging keeps the previous release when packaging fails", async () => {
  const { root, outputs, destination, options, archives } = await createReleaseFixture();
  try {
    const before = await fileHashes(destination);
    await assert.rejects(
      stageReleaseDirectory({
        ...options,
        packageWindows: archivePackager(archives.windows),
        packageMac: async () => {
          throw new Error("simulated macOS packaging failure");
        },
      }),
      /simulated macOS packaging failure/,
    );
    assert.deepEqual(await fileHashes(destination), before);
    assert.deepEqual(await readdir(outputs), ["release-v26.12.8.2"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release staging keeps the previous release when the audit rejects the candidate", async () => {
  const { root, outputs, destination, options, archives } = await createReleaseFixture();
  try {
    const before = await fileHashes(destination);
    await assert.rejects(
      stageReleaseDirectory({
        ...options,
        packageWindows: async (path: string) => {
          await writeFile(path, archives.windows);
          await writeFile(join(dirname(path), "watcher-state.json"), "{}\n", "utf8");
        },
        packageMac: macArchivePackager(archives.mac),
        finalize: (output) => finalizeReleaseDirectory(output, { stdio: "pipe" }),
      }),
      (error: { stderr?: Buffer }) =>
        /watcher-state\.json: private runtime state must not be packaged/.test(String(error.stderr)),
    );
    assert.deepEqual(await fileHashes(destination), before);
    assert.deepEqual(await readdir(outputs), ["release-v26.12.8.2"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release staging rejects an unusable macOS launcher archive and keeps the previous release", async () => {
  const { root, outputs, destination, options, archives } = await createReleaseFixture();
  try {
    const before = await fileHashes(destination);
    const entries = macLauncherEntries("broken");
    const withMode = (suffix: string, mode: number) =>
      storedZip(...entries.map((entry) => (entry.name.endsWith(suffix) ? { ...entry, mode } : entry)));
    const cases: Array<[Buffer, RegExp]> = [
      [storedZip(...entries.slice(1)), /is missing agent-deck-macos\.mjs/],
      [withMode("start-agent-deck.sh", 0o100644), /start-agent-deck\.sh is not executable/],
      [withMode("start-agent-deck.sh", 0o100645), /start-agent-deck\.sh is not executable/],
      [withMode("start-agent-deck.sh", 0o100111), /start-agent-deck\.sh is not readable/],
      [withMode("Start Agent Deck.command", 0o100644), /Start Agent Deck\.command is not executable/],
      [withMode("agent-deck-macos.mjs", 0o100044), /agent-deck-macos\.mjs is not readable/],
      [withMode("agent-deck-macos.mjs", 0o120755), /agent-deck-macos\.mjs is not a regular file/],
      [Buffer.from("not a ZIP"), /is unreadable/],
    ];
    for (const [archive, expected] of cases) {
      const supplied = join(root, "supplied.zip");
      await writeFile(supplied, archive);
      for (const source of [
        { packageMac: macArchivePackager(archive) },
        { suppliedMacArchive: supplied, packageMac: async () => false },
      ]) {
        await assert.rejects(
          stageReleaseDirectory({ ...options, packageWindows: archivePackager(archives.windows), ...source }),
          expected,
        );
      }
    }
    assert.deepEqual(await fileHashes(destination), before);
    assert.deepEqual(await readdir(outputs), ["release-v26.12.8.2"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release staging restores the previous release when the final move fails", async () => {
  const { root, outputs, destination, options, archives } = await createReleaseFixture();
  try {
    const before = await fileHashes(destination);
    let injected = false;
    const rename = async (from: string, to: string) => {
      if (!injected && from.includes(".staging-") && to === destination) {
        injected = true;
        throw new Error("simulated final move failure");
      }
      await renamePath(from, to);
    };
    await assert.rejects(
      stageReleaseDirectory({
        ...options,
        packageWindows: archivePackager(archives.windows),
        packageMac: macArchivePackager(archives.mac),
        rename,
      }),
      /simulated final move failure/,
    );
    assert.ok(injected);
    assert.deepEqual(await fileHashes(destination), before);
    assert.deepEqual(await readdir(outputs), ["release-v26.12.8.2"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release staging replaces the release with an audited candidate and copies a supplied archive first", async () => {
  const { root, outputs, destination, options, archives } = await createReleaseFixture();
  try {
    let macPackagerCalled = false;
    await stageReleaseDirectory({
      ...options,
      suppliedMacArchive: join(destination, releaseMacArchive),
      packageWindows: archivePackager(archives.windows),
      packageMac: async () => {
        macPackagerCalled = true;
        return false;
      },
    });
    assert.equal(macPackagerCalled, false);
    assert.deepEqual(await readdir(outputs), ["release-v26.12.8.2"]);
    assert.deepEqual(
      (await readdir(destination)).sort(),
      [releaseMacArchive, releaseWindowsArchive, releasePluginName, "SHA256SUMS.txt"].sort(),
    );
    assert.ok((await readFile(join(destination, releasePluginName))).equals(archives.plugin));
    assert.ok((await readFile(join(destination, releaseWindowsArchive))).equals(archives.windows));
    assert.ok((await readFile(join(destination, releaseMacArchive))).equals(archives.suppliedMac));

    const sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");
    const expectedChecksums = [
      `${sha(archives.suppliedMac)}  ${releaseMacArchive}`,
      `${sha(archives.windows)}  ${releaseWindowsArchive}`,
      `${sha(archives.plugin)}  ${releasePluginName}`,
    ].join("\n");
    assert.equal(await readFile(join(destination, "SHA256SUMS.txt"), "utf8"), `${expectedChecksums}\n`);
    const audit = spawnSync(process.execPath, [auditScript, destination], { encoding: "utf8" });
    assert.equal(audit.status, 0, audit.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release preparation keeps its npm entry point, Windows npm shim, and platform packagers", async () => {
  const [packageJson, source] = await Promise.all([
    text("package.json").then(JSON.parse),
    text("scripts/prepare-release.mjs"),
  ]);
  assert.equal(packageJson.scripts["release:prepare"], "node scripts/prepare-release.mjs");
  // Windows cannot execFile npm without its .cmd shim.
  assert.ok(source.includes('"npm.cmd"'));
  for (const packager of ["package-windows-release.ps1", "package-macos-release.sh"]) {
    assert.ok(source.includes(`"${packager}"`), `${packager} is referenced`);
    await access(new URL(`../scripts/${packager}`, import.meta.url));
  }
});

test("npm and Stream Deck release versions use their required compatible forms", async () => {
  const [packageJson, manifest] = await Promise.all([
    text("package.json").then(JSON.parse),
    text("static/manifest.json").then(JSON.parse),
  ]);
  assert.equal(manifest.Version, manifestVersionForPackage(packageJson.version));
});

test("release skill verifies relative checksum entries from the artifact directory", async () => {
  const checks = await text(".claude/skills/release/references/checks.md");
  assert.match(checks, /\(cd outputs\/release-vYY\.M\.D\.N && shasum -a 256 -c SHA256SUMS\.txt\)/);
});

async function assertPackagedT3Links(output: string, source: Buffer): Promise<void> {
  for (const guide of ["README.md", "README.ru.md", "docs/ARCHITECTURE.md"]) {
    const contents = await readFile(join(output, guide), "utf8");
    let links = 0;
    for (const match of contents.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = match[1]!.split("#")[0]!;
      if (posix.basename(target) !== "T3CODE_COMPATIBILITY.md") continue;
      const resolved = posix.normalize(posix.join(posix.dirname(guide), target));
      assert.equal(resolved, "docs/T3CODE_COMPATIBILITY.md", `${guide} links to ${match[1]}`);
      assert.deepEqual(await readFile(join(output, resolved)), source);
      links += 1;
    }
    assert.ok(links > 0, `${guide} contains a T3 compatibility link`);
  }
}

test("both launcher packages resolve T3 compatibility links from shipped guides to the source", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-launcher-t3-docs-"));
  try {
    for (const name of ["docs", "launcher", "README.md", "README.ru.md", "LICENSE", "SECURITY.md", "CONTRIBUTING.md"]) {
      await cp(new URL(`../${name}`, import.meta.url), join(root, name), { recursive: true });
    }
    await mkdir(join(root, "node_modules"));
    await cp(new URL("../node_modules/ws", import.meta.url), join(root, "node_modules/ws"), { recursive: true });
    // Public docs packaging is the boundary here; unrelated runtime bundles use empty entries.
    await writeFile(join(root, "launcher/runtime-override.ts"), "export {};\n");
    await writeFile(join(root, "launcher/macos/agent-deck-macos.ts"), "export {};\n");
    await execFileAsync(process.execPath, [fileURLToPath(new URL("../scripts/build-launcher.mjs", import.meta.url))], {
      cwd: root,
    });

    const source = await readFile(new URL("../docs/T3CODE_COMPATIBILITY.md", import.meta.url));
    for (const name of ["agent-deck-launcher", "agent-deck-launcher-macos"]) {
      const output = join(root, "release", name);
      await assertPackagedT3Links(output, source);
      for (const excluded of ["CHANGELOG.md", "PRODUCT.md", "docs/plans", "docs/maintenance"]) {
        await assert.rejects(access(join(output, excluded)), { code: "ENOENT" });
      }
    }

    const missing = join(root, "release", "agent-deck-launcher");
    await rm(join(missing, "docs/T3CODE_COMPATIBILITY.md"));
    await assert.rejects(assertPackagedT3Links(missing, source), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CI and TESTING run the documented validation checks, including check:version", async () => {
  const [workflow, testing] = await Promise.all([text(".github/workflows/ci.yml"), text("TESTING.md")]);
  assert.deepEqual(
    [...workflow.matchAll(/^\s*- run: npm (?:run )?(\S+)\s*$/gmu)]
      .map((match) => match[1])
      .filter((command) => command !== "ci"),
    ["lint", "check:boundaries", "check", "check:version", "test", "validate"],
  );
  assert.match(testing, /`npm run check:version`/);
  assert.match(testing, /same six checks/u);
});
