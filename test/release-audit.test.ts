import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OFFICIAL_KEYCAP_IDS } from "#codex";
import { auditReleaseRoots } from "../scripts/audit-release.mjs";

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
    assert.deepEqual(await auditReleaseRoots([clean]), []);

    await writeFile(join(clean, "._manifest.json"), "local metadata\n", "utf8");
    const metadataFailures = await auditReleaseRoots([clean]);
    assert.ok(metadataFailures.length > 0);
    assert.match(metadataFailures.join("\n"), /platform metadata must not be packaged/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release audit rejects every official Codex keycap SVG, regardless of case", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-keycap-audit-"));
  try {
    await writeFile(join(root, "category-icon.svg"), "<svg/>\n", "utf8");
    assert.deepEqual(await auditReleaseRoots([root]), []);
    for (const [index, id] of OFFICIAL_KEYCAP_IDS.entries()) {
      await writeFile(join(root, `${index % 2 ? id.toLowerCase() : id}.svg`), "<svg/>\n", "utf8");
    }
    const failures = await auditReleaseRoots([root]);
    assert.ok(failures.length > 0);
    const failureText = failures.join("\n");
    for (const id of OFFICIAL_KEYCAP_IDS) {
      const escaped = id.replace(/[+]/g, "\\+");
      assert.match(
        failureText,
        new RegExp(`[\\\\/]${escaped}\\.svg: protected Codex keycap SVG must not be packaged`, "i"),
        id,
      );
    }
    assert.doesNotMatch(failureText, /category-icon\.svg/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release audit inspects supported archives and rejects unsafe entry paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-archive-audit-"));
  try {
    const archive = join(root, "release.zip");
    await writeFile(archive, buildZip([["bundle/relay-client.json", "{}\n"]]));
    const privateFailures = await auditReleaseRoots([archive]);
    assert.ok(privateFailures.length > 0);
    const privateText = privateFailures.join("\n");
    assert.match(privateText, /private runtime state must not be packaged/);
    assert.match(privateText, /release\.zip!\/bundle\/relay-client\.json/);

    await writeFile(archive, buildZip([["../relay-client.json", "{}\n"]]));
    const traversalFailures = await auditReleaseRoots([archive]);
    assert.ok(traversalFailures.length > 0);
    assert.match(traversalFailures.join("\n"), /unsafe archive entry path/);

    const plugin = join(root, "clean.streamDeckPlugin");
    await writeFile(plugin, buildZip([["plugin/manifest.json", '{"Name":"Public"}\n']]));
    assert.deepEqual(await auditReleaseRoots([plugin]), []);

    const corrupt = buildZip([["plugin/manifest.json", '{"Name":"Public"}\n']]);
    const payloadOffset = 30 + Buffer.byteLength("plugin/manifest.json");
    corrupt[payloadOffset] = corrupt[payloadOffset]! ^ 0xff;
    await writeFile(plugin, corrupt);
    const corruptFailures = await auditReleaseRoots([plugin]);
    assert.ok(corruptFailures.length > 0);
    assert.match(corruptFailures.join("\n"), /CRC-32 mismatch/);

    const falseEndSignature = Buffer.alloc(30);
    falseEndSignature.writeUInt32LE(0x06054b50, 0);
    await writeFile(plugin, buildZip([["plugin/manifest.json", "{}\n"]], falseEndSignature));
    assert.deepEqual(await auditReleaseRoots([plugin]), []);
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
      const treeFailures = (await auditReleaseRoots([dir])).join("\n");
      assert.ok(
        treeFailures.includes(`${name}: private runtime state must not be packaged`),
        `${name} in tree: ${treeFailures}`,
      );

      const zip = join(root, `archive-${index}.zip`);
      await writeFile(zip, buildZip([[`bundle/${name}`, "fixture\n"]]));
      const zipFailures = (await auditReleaseRoots([zip])).join("\n");
      assert.ok(
        zipFailures.includes(`${name}: private runtime state must not be packaged`),
        `${name} in ZIP: ${zipFailures}`,
      );

      const plugin = join(root, `archive-${index}.streamDeckPlugin`);
      await writeFile(plugin, buildZip([[`plugin/${name}`, "fixture\n"]]));
      const pluginFailures = (await auditReleaseRoots([plugin])).join("\n");
      assert.ok(
        pluginFailures.includes(`${name}: private runtime state must not be packaged`),
        `${name} in plugin: ${pluginFailures}`,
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
    assert.deepEqual(await auditReleaseRoots([publicRoot]), []);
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
        return auditReleaseRoots([archive]);
      };

      const linkFailures = await audit([["bundle/linked.txt", "../../outside", 0o120777]]);
      assert.ok(linkFailures.length > 0);
      assert.ok(
        linkFailures.join("\n").includes("!/bundle/linked.txt: symbolic links must not be packaged"),
        linkFailures.join("\n"),
      );

      for (const nested of ["bundle/inner.zip", "bundle/Inner.streamDeckPlugin"]) {
        const nestedFailures = await audit([[nested, "opaque", 0o100644]]);
        assert.ok(nestedFailures.length > 0, nested);
        assert.ok(
          nestedFailures.join("\n").includes(`!/${nested}: nested archive must not be packaged`),
          nestedFailures.join("\n"),
        );
      }

      const regularFailures = await audit([
        ["bundle/", "", 0o040755],
        ["bundle/run.sh", "exit 0\n", 0o100755],
      ]);
      assert.deepEqual(regularFailures, []);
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
    const fileLinkFailures = (await auditReleaseRoots([tree])).join("\n");
    assert.ok(fileLinkFailures.includes("linked.txt: symbolic links must not be packaged"), fileLinkFailures);
    assert.doesNotMatch(fileLinkFailures, /private-owner/);

    await rm(join(tree, "linked.txt"));
    await symlink(outside, join(tree, "linked-dir"));
    const directoryLinkFailures = (await auditReleaseRoots([tree])).join("\n");
    assert.ok(directoryLinkFailures.includes("linked-dir: symbolic links must not be packaged"), directoryLinkFailures);
    assert.doesNotMatch(directoryLinkFailures, /watcher-ready\.json|private-owner/);

    await rm(join(tree, "linked-dir"));
    await symlink(tree, join(tree, "nested", "loop"));
    const cycleFailures = (await auditReleaseRoots([tree])).join("\n");
    assert.ok(cycleFailures.includes("loop: symbolic links must not be packaged"), cycleFailures);
    assert.doesNotMatch(cycleFailures, /ELOOP|too many symbolic links/);

    await rm(join(tree, "nested", "loop"));
    assert.deepEqual(await auditReleaseRoots([tree]), []);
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
    assert.deepEqual(await auditReleaseRoots([archive]), []);
    const central = clean.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    clean.writeUInt32LE(0, central + 16);
    await writeFile(archive, clean);
    const corruptFailures = await auditReleaseRoots([archive]);
    assert.ok(corruptFailures.length > 0);
    assert.match(corruptFailures.join("\n"), /CRC-32 mismatch/);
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

test("release audit decodes UTF-8 vs latin1 entry names and ZIP64 extra fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-zip-flags-audit-"));
  try {
    const archive = join(root, "flags.zip");
    const utf8Name = Buffer.from("café/watcher-ready.json", "utf8");
    const contents = Buffer.from("{}\n", "utf8");
    const makeSingleEntryZip = (nameBytes: Buffer, flags: number, { zip64 = false, includeZip64Extra = true } = {}) => {
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt32LE(crc32(contents), 14);
      local.writeUInt32LE(contents.length, 18);
      local.writeUInt32LE(contents.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      const extra =
        zip64 && includeZip64Extra
          ? (() => {
              const buffer = Buffer.alloc(28);
              buffer.writeUInt16LE(0x0001, 0);
              buffer.writeUInt16LE(24, 2);
              buffer.writeBigUInt64LE(BigInt(contents.length), 4);
              buffer.writeBigUInt64LE(BigInt(contents.length), 12);
              buffer.writeBigUInt64LE(0n, 20);
              return buffer;
            })()
          : Buffer.alloc(0);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(flags, 8);
      central.writeUInt32LE(crc32(contents), 16);
      central.writeUInt32LE(zip64 ? 0xffffffff : contents.length, 20);
      central.writeUInt32LE(zip64 ? 0xffffffff : contents.length, 24);
      central.writeUInt16LE(nameBytes.length, 28);
      central.writeUInt16LE(extra.length, 30);
      central.writeUInt32LE(zip64 ? 0xffffffff : 0, 42);
      const localOffset = local.length + nameBytes.length + contents.length;
      const centralSize = central.length + nameBytes.length + extra.length;
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(1, 8);
      end.writeUInt16LE(1, 10);
      end.writeUInt32LE(centralSize, 12);
      end.writeUInt32LE(localOffset, 16);
      return Buffer.concat([local, nameBytes, contents, central, nameBytes, extra, end]);
    };

    await writeFile(archive, makeSingleEntryZip(utf8Name, 0x800));
    const utf8Failures = (await auditReleaseRoots([archive])).join("\n");
    assert.ok(utf8Failures.includes("!/café/watcher-ready.json: private runtime state must not be packaged"));

    const latin1Name = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]);
    await writeFile(archive, makeSingleEntryZip(latin1Name, 0));
    assert.deepEqual(await auditReleaseRoots([archive]), []);

    await writeFile(archive, makeSingleEntryZip(Buffer.from("public.txt", "utf8"), 0, { zip64: true }));
    assert.deepEqual(await auditReleaseRoots([archive]), []);

    await writeFile(
      archive,
      makeSingleEntryZip(Buffer.from("public.txt", "utf8"), 0, { zip64: true, includeZip64Extra: false }),
    );
    const missingZip64Failures = (await auditReleaseRoots([archive])).join("\n");
    assert.match(missingZip64Failures, /missing ZIP64 extra field/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
