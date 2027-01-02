import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fsPromises, { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readBoundedRegularFile } from "../src/runtime/file-read.js";

test("readBoundedRegularFile reads valid files up to maxBytes and rejects oversized files", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-deck-file-read-"));
  context.after(() => rm(dir, { recursive: true, force: true }));

  const emptyPath = join(dir, "empty.txt");
  const exactPath = join(dir, "exact.txt");
  const overPath = join(dir, "over.txt");
  await writeFile(emptyPath, "", "utf8");
  await writeFile(exactPath, "éééé", "utf8"); // 8 UTF-8 bytes
  await writeFile(overPath, "123456789", "utf8");

  assert.equal(await readBoundedRegularFile(emptyPath, 8), "");
  assert.equal(await readBoundedRegularFile(exactPath, 8), "éééé");
  assert.equal(await readBoundedRegularFile(overPath, 8), null);
  assert.equal(await readBoundedRegularFile(dir, 8), null);
  await assert.rejects(() => readBoundedRegularFile(join(dir, "missing.txt"), 8), { code: "ENOENT" });
});

test("readBoundedRegularFile rejects symlinks, FIFOs, foreign uid, dev/ino swaps, and growth past maxBytes", {
  skip: process.platform === "win32",
  timeout: 5_000,
}, async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-deck-file-read-posix-"));
  context.after(() => rm(dir, { recursive: true, force: true }));

  const targetPath = join(dir, "target.txt");
  const linkPath = join(dir, "link.txt");
  const fifoPath = join(dir, "pipe.fifo");
  await writeFile(targetPath, "ok", "utf8");
  await symlink(targetPath, linkPath);
  execFileSync("mkfifo", [fifoPath]);

  assert.equal(await readBoundedRegularFile(linkPath, 64), null);
  assert.equal(await readBoundedRegularFile(fifoPath, 64), null);

  // Caller accept predicate runs after ownership/identity checks.
  assert.equal(await readBoundedRegularFile(targetPath, 64, { accept: () => false }), null);
  assert.equal(await readBoundedRegularFile(targetPath, 64, { accept: () => true }), "ok");

  // Foreign uid rejection.
  const originalGetuid = process.getuid;
  assert.ok(originalGetuid);
  context.mock.method(process as { getuid: () => number }, "getuid", () => originalGetuid() + 1);
  assert.equal(await readBoundedRegularFile(targetPath, 64), null);
  context.mock.restoreAll();

  // TOCTOU dev/ino mismatch and post-stat growth past maxBytes.
  const originalOpen = fsPromises.open;
  const swappedPath = join(dir, "swapped.txt");
  await writeFile(swappedPath, "hi", "utf8");
  context.mock.method(fsPromises, "open", (async () => ({
    stat: async () => ({
      isFile: () => true,
      size: 2,
      dev: -1,
      ino: -1,
      uid: process.getuid?.() ?? 0,
    }),
    read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }),
    close: async () => {},
  })) as unknown as typeof fsPromises.open);
  syncBuiltinESMExports();
  try {
    assert.equal(await readBoundedRegularFile(swappedPath, 64), null);
  } finally {
    fsPromises.open = originalOpen;
    syncBuiltinESMExports();
  }

  const subdir = join(dir, "sub");
  await mkdir(subdir);
  assert.equal(await readBoundedRegularFile(subdir, 64), null);
});
