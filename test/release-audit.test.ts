import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OFFICIAL_KEYCAP_IDS } from "#codex";

const auditScript = fileURLToPath(new URL("../scripts/audit-release.mjs", import.meta.url));

function buildZip(entries: Array<[string, string, number?]>, comment = Buffer.alloc(0), method = 0): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  for (const [name, value, mode = 0] of entries) {
    const nameBytes = Buffer.from(name);
    const contents = Buffer.from(value);
    const compressed = method === 8 ? deflateRawSync(contents) : contents;
    const local = Buffer.alloc(30);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(contents), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(contents), 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, nameBytes);
    localOffset += local.length + nameBytes.length + compressed.length;
  }
  const centralSize = centralParts.reduce((size, part) => size + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(localOffset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...localParts, ...centralParts, end, comment]);
}

test("release audit accepts explicit clean roots and rejects private state", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-audit-"));
  try {
    const clean = join(root, "clean");
    await mkdir(clean);
    await writeFile(join(clean, "README.txt"), "public release fixture\n", "utf8");
    const cleanResult = spawnSync(process.execPath, [auditScript, clean], { encoding: "utf8" });
    assert.equal(cleanResult.status, 0, cleanResult.stderr);
    assert.match(cleanResult.stdout, /passed for 1 artifact roots/);

    await writeFile(join(clean, "watcher-ready.json"), "{}\n", "utf8");
    const privateResult = spawnSync(process.execPath, [auditScript, clean], { encoding: "utf8" });
    assert.equal(privateResult.status, 1);
    assert.match(privateResult.stderr, /private runtime state must not be packaged/);

    await rm(join(clean, "watcher-ready.json"));
    await mkdir(join(clean, "static", "property-inspector"), { recursive: true });
    await writeFile(join(clean, "static", "property-inspector", "shared.css"), "body { color: #fff; }\n", "utf8");
    await writeFile(join(clean, "static", "property-inspector", "shared.js"), "window.shared = {};\n", "utf8");
    const inspectorResult = spawnSync(process.execPath, [auditScript, clean], { encoding: "utf8" });
    assert.equal(inspectorResult.status, 0, inspectorResult.stderr);

    await writeFile(join(clean, "._manifest.json"), "local metadata\n", "utf8");
    const metadataResult = spawnSync(process.execPath, [auditScript, clean], { encoding: "utf8" });
    assert.equal(metadataResult.status, 1);
    assert.match(metadataResult.stderr, /platform metadata must not be packaged/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release audit rejects every official Codex keycap SVG, regardless of case", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-keycap-audit-"));
  try {
    await writeFile(join(root, "category-icon.svg"), "<svg/>\n", "utf8");
    const publicResult = spawnSync(process.execPath, [auditScript, root], { encoding: "utf8" });
    assert.equal(publicResult.status, 0, publicResult.stderr);
    for (const [index, id] of OFFICIAL_KEYCAP_IDS.entries()) {
      await writeFile(join(root, `${index % 2 ? id.toLowerCase() : id}.svg`), "<svg/>\n", "utf8");
    }
    const result = spawnSync(process.execPath, [auditScript, root], { encoding: "utf8" });
    assert.equal(result.status, 1);
    for (const id of OFFICIAL_KEYCAP_IDS) {
      const escaped = id.replace(/[+]/g, "\\+");
      assert.match(
        result.stderr,
        new RegExp(`[\\\\/]${escaped}\\.svg: protected Codex keycap SVG must not be packaged`, "i"),
        id,
      );
    }
    assert.doesNotMatch(result.stderr, /category-icon\.svg/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release audit inspects supported archives and rejects unsafe entry paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-archive-audit-"));
  try {
    const archive = join(root, "release.zip");
    await writeFile(archive, buildZip([["bundle/relay-client.json", "{}\n"]]));
    const privateResult = spawnSync(process.execPath, [auditScript, archive], { encoding: "utf8" });
    assert.equal(privateResult.status, 1);
    assert.match(privateResult.stderr, /private runtime state must not be packaged/);
    assert.match(privateResult.stderr, /release\.zip!\/bundle\/relay-client\.json/);

    await writeFile(archive, buildZip([["../relay-client.json", "{}\n"]]));
    const traversalResult = spawnSync(process.execPath, [auditScript, archive], { encoding: "utf8" });
    assert.equal(traversalResult.status, 1);
    assert.match(traversalResult.stderr, /unsafe archive entry path/);

    const plugin = join(root, "clean.streamDeckPlugin");
    await writeFile(plugin, buildZip([["plugin/manifest.json", '{"Name":"Public"}\n']]));
    const cleanResult = spawnSync(process.execPath, [auditScript, plugin], { encoding: "utf8" });
    assert.equal(cleanResult.status, 0, cleanResult.stderr);

    const corrupt = buildZip([["plugin/manifest.json", '{"Name":"Public"}\n']]);
    const payloadOffset = 30 + Buffer.byteLength("plugin/manifest.json");
    corrupt[payloadOffset] = corrupt[payloadOffset]! ^ 0xff;
    await writeFile(plugin, corrupt);
    const corruptResult = spawnSync(process.execPath, [auditScript, plugin], { encoding: "utf8" });
    assert.equal(corruptResult.status, 1);
    assert.match(corruptResult.stderr, /CRC-32 mismatch/);

    const falseEndSignature = Buffer.alloc(30);
    falseEndSignature.writeUInt32LE(0x06054b50, 0);
    await writeFile(plugin, buildZip([["plugin/manifest.json", "{}\n"]], falseEndSignature));
    const commentResult = spawnSync(process.execPath, [auditScript, plugin], { encoding: "utf8" });
    assert.equal(commentResult.status, 0, commentResult.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release audit rejects current private state by basename in trees, ZIPs, and plugins", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-private-name-audit-"));
  try {
    const names = [
      "T3Code.json",
      "T3Code-Connect.lock",
      "T3Code-Connect.Lock.Reclaim",
      "t3code-connect.lock.fixture.tmp",
      "OpenCode-Identity.Key",
      "Watcher.Stderr.LOG",
      "OpenCode.Settings",
      "Server-Runtime.Json",
      "t3code.json.4242.tmp",
      ".tmp-4242-0123456789abcdef-opencode-identity.key",
      "Watcher.log.previous",
      ".codex-micro-bridge.json.4242.fixture.tmp",
      ".host.json.4242.fixture.tmp",
      "host.json.4242.fixture.tmp",
      ".watcher-state.json.4242.fixture.tmp",
      ".t3code.json.4242.fixture.tmp",
    ];
    for (const [index, name] of names.entries()) {
      const dir = join(root, `tree-${index}`);
      await mkdir(dir);
      await writeFile(join(dir, name), "fixture\n", "utf8");
      const treeResult = spawnSync(process.execPath, [auditScript, dir], { encoding: "utf8" });
      assert.equal(treeResult.status, 1, `${name} in tree`);
      assert.ok(treeResult.stderr.includes(`${name}: private runtime state must not be packaged`), treeResult.stderr);

      const zip = join(root, `archive-${index}.zip`);
      await writeFile(zip, buildZip([[`bundle/${name}`, "fixture\n"]]));
      const zipResult = spawnSync(process.execPath, [auditScript, zip], { encoding: "utf8" });
      assert.equal(zipResult.status, 1, `${name} in ZIP`);
      assert.ok(zipResult.stderr.includes(`${name}: private runtime state must not be packaged`), zipResult.stderr);

      const plugin = join(root, `archive-${index}.streamDeckPlugin`);
      await writeFile(plugin, buildZip([[`plugin/${name}`, "fixture\n"]]));
      const pluginResult = spawnSync(process.execPath, [auditScript, plugin], { encoding: "utf8" });
      assert.equal(pluginResult.status, 1, `${name} in plugin`);
      assert.ok(
        pluginResult.stderr.includes(`${name}: private runtime state must not be packaged`),
        pluginResult.stderr,
      );
    }

    const publicRoot = join(root, "public");
    await mkdir(publicRoot);
    await writeFile(
      join(publicRoot, "opencode.settings.md"),
      "Documents mention t3code.json, opencode.settings, and watcher.stderr.log.\n",
      "utf8",
    );
    await writeFile(join(publicRoot, "provider-mark.svg"), "<svg/>\n", "utf8");
    const publicResult = spawnSync(process.execPath, [auditScript, publicRoot], { encoding: "utf8" });
    assert.equal(publicResult.status, 0, publicResult.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release audit rejects symlinks and nested archives inside ZIPs and plugins", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-entry-type-audit-"));
  try {
    for (const extension of [".zip", ".streamDeckPlugin"]) {
      const archive = join(root, `release${extension}`);
      const audit = async (entries: Array<[string, string, number?]>) => {
        await writeFile(archive, buildZip(entries));
        return spawnSync(process.execPath, [auditScript, archive], { encoding: "utf8" });
      };

      const link = await audit([["bundle/linked.txt", "../../outside", 0o120777]]);
      assert.equal(link.status, 1);
      assert.ok(link.stderr.includes("!/bundle/linked.txt: symbolic links must not be packaged"), link.stderr);

      for (const nested of ["bundle/inner.zip", "bundle/Inner.streamDeckPlugin"]) {
        const result = await audit([[nested, "opaque", 0o100644]]);
        assert.equal(result.status, 1, nested);
        assert.ok(result.stderr.includes(`!/${nested}: nested archive must not be packaged`), result.stderr);
      }

      const regular = await audit([
        ["bundle/", "", 0o040755],
        ["bundle/run.sh", "exit 0\n", 0o100755],
      ]);
      assert.equal(regular.status, 0, regular.stderr);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release audit rejects filesystem symlinks without traversing them", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-symlink-audit-"));
  try {
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "private.txt"), "/Users/private-owner/fixture\n", "utf8");
    await writeFile(join(outside, "watcher-ready.json"), "{}\n", "utf8");
    const tree = join(root, "tree");
    await mkdir(join(tree, "nested"), { recursive: true });

    await symlink(join(outside, "private.txt"), join(tree, "linked.txt"));
    const fileLink = spawnSync(process.execPath, [auditScript, tree], { encoding: "utf8" });
    assert.equal(fileLink.status, 1);
    assert.ok(fileLink.stderr.includes("linked.txt: symbolic links must not be packaged"), fileLink.stderr);
    assert.doesNotMatch(fileLink.stderr, /private-owner/);

    await rm(join(tree, "linked.txt"));
    await symlink(outside, join(tree, "linked-dir"));
    const directoryLink = spawnSync(process.execPath, [auditScript, tree], { encoding: "utf8" });
    assert.equal(directoryLink.status, 1);
    assert.ok(directoryLink.stderr.includes("linked-dir: symbolic links must not be packaged"), directoryLink.stderr);
    assert.doesNotMatch(directoryLink.stderr, /watcher-ready\.json|private-owner/);

    await rm(join(tree, "linked-dir"));
    await symlink(tree, join(tree, "nested", "loop"));
    const cycle = spawnSync(process.execPath, [auditScript, tree], { encoding: "utf8" });
    assert.equal(cycle.status, 1);
    assert.ok(cycle.stderr.includes("loop: symbolic links must not be packaged"), cycle.stderr);
    assert.doesNotMatch(cycle.stderr, /ELOOP|too many symbolic links/);

    await rm(join(tree, "nested", "loop"));
    const clean = spawnSync(process.execPath, [auditScript, tree], { encoding: "utf8" });
    assert.equal(clean.status, 0, clean.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Independent archive boundary: real method-8 bytes and sparse oversized input.
test("release audit handles deflated CRC integrity and rejects oversized input before reading it", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deflated-audit-"));
  try {
    const archive = join(root, "deflated.zip");
    const clean = buildZip([["public.txt", "public compressed content"]], Buffer.alloc(0), 8);
    await writeFile(archive, clean);
    assert.equal(spawnSync(process.execPath, [auditScript, archive], { encoding: "utf8" }).status, 0);
    const central = clean.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    clean.writeUInt32LE(0, central + 16);
    await writeFile(archive, clean);
    const corrupt = spawnSync(process.execPath, [auditScript, archive], { encoding: "utf8" });
    assert.equal(corrupt.status, 1);
    assert.match(corrupt.stderr, /CRC-32 mismatch/);
    const handle = await open(archive, "w");
    await handle.truncate(512 * 1024 * 1024 + 1);
    await handle.close();
    // A 64 MiB V8 heap is adequate for rejection; the old reader allocates the
    // entire sparse file as external memory. Resource usage measures that leak.
    const oversized = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=64",
        "--import",
        "data:text/javascript,process.on('exit',()=>console.error('MAX_RSS='+process.resourceUsage().maxRSS))",
        auditScript,
        archive,
      ],
      {
        encoding: "utf8",
      },
    );
    assert.equal(oversized.status, 1);
    assert.match(oversized.stderr, /archive exceeds 536870912 bytes/);
    assert.ok(Number(oversized.stderr.match(/MAX_RSS=(\d+)/)?.[1]) < 128 * 1024, oversized.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release audit rejects an archive that grows past the size cap after stat", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-growing-audit-"));
  try {
    const archive = join(root, "growing.zip");
    await writeFile(archive, buildZip([["public.txt", "ok"]]));
    const hook = join(root, "grow-hook.mjs");
    await writeFile(
      hook,
      `import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const maxArchiveBytes = 512 * 1024 * 1024;
const realOpen = fsp.open;
fsp.open = async (path, ...rest) => {
  if (!String(path).endsWith("growing.zip")) return realOpen(path, ...rest);
  return {
    stat: async () => ({ size: maxArchiveBytes }),
    read: async (_buffer, _offset, length) => ({ bytesRead: length }),
    close: async () => {},
  };
};
syncBuiltinESMExports();
`,
      "utf8",
    );
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(hook).href, auditScript, archive], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /archive exceeds 536870912 bytes/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
