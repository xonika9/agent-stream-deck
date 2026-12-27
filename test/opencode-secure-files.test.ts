import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { nodeOpenCodeFileAccess, UnsafeOpenCodeFileError } from "#opencode";

test("service secrets require private mode while Desktop settings may be owner-write-only", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-files-"));
  const path = join(root, "settings");
  try {
    await writeFile(path, "fixture", { mode: 0o644 });
    await assert.rejects(() => nodeOpenCodeFileAccess.readSecure(path, 1024, process.getuid?.()));
    assert.equal(
      (await nodeOpenCodeFileAccess.readSecure(path, 1024, process.getuid?.(), "owner-write")).toString(),
      "fixture",
    );
    await chmod(path, 0o666);
    await assert.rejects(() => nodeOpenCodeFileAccess.readSecure(path, 1024, process.getuid?.(), "owner-write"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reads clean owner-only regular files within the byte limit as UTF-8", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-files-"));
  const path = join(root, "settings.json");
  const content = '{"token":"private-fixture","note":"привет"}';
  const size = Buffer.byteLength(content, "utf8");
  try {
    await writeFile(path, content, { mode: 0o600 });
    assert.deepEqual(await nodeOpenCodeFileAccess.readSecure(path, size, process.getuid?.()), Buffer.from(content));
    assert.equal(
      (await nodeOpenCodeFileAccess.readSecure(path, size + 1, process.getuid?.())).toString("utf8"),
      content,
    );
    const wrongUid = (process.getuid?.() ?? 0) + 1;
    await assert.rejects(() => nodeOpenCodeFileAccess.readSecure(path, 1024, wrongUid), UnsafeOpenCodeFileError);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects files larger than the byte limit", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-files-"));
  const path = join(root, "settings.json");
  try {
    await writeFile(path, "12345", { mode: 0o600 });
    await assert.rejects(() => nodeOpenCodeFileAccess.readSecure(path, 4, process.getuid?.()), UnsafeOpenCodeFileError);
    assert.equal((await nodeOpenCodeFileAccess.readSecure(path, 5, process.getuid?.())).toString("utf8"), "12345");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects symlinked private files without following them", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-files-"));
  const target = join(root, "target");
  const linkPath = join(root, "linked");
  try {
    await writeFile(target, "fixture", { mode: 0o600 });
    await symlink(target, linkPath);
    await assert.rejects(
      () => nodeOpenCodeFileAccess.readSecure(linkPath, 1024, process.getuid?.()),
      UnsafeOpenCodeFileError,
    );
    assert.equal(await readFile(target, "utf8"), "fixture");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects hardlinked private files", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-files-"));
  const original = join(root, "original");
  const alias = join(root, "alias");
  try {
    await writeFile(original, "fixture", { mode: 0o600 });
    await link(original, alias);
    assert.equal((await stat(original)).nlink, 2);
    await assert.rejects(
      () => nodeOpenCodeFileAccess.readSecure(original, 1024, process.getuid?.()),
      UnsafeOpenCodeFileError,
    );
    await assert.rejects(
      () => nodeOpenCodeFileAccess.readSecure(alias, 1024, process.getuid?.()),
      UnsafeOpenCodeFileError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects non-regular private paths such as directories", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-files-"));
  const directory = join(root, "directory");
  try {
    await mkdir(directory);
    await assert.rejects(
      () => nodeOpenCodeFileAccess.readSecure(directory, 1024, process.getuid?.()),
      UnsafeOpenCodeFileError,
    );
    await assert.rejects(
      () => nodeOpenCodeFileAccess.readSecure(join(root, "missing"), 1024, process.getuid?.()),
      UnsafeOpenCodeFileError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lists directory entries and treats missing directories as empty", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-files-"));
  try {
    await writeFile(join(root, "beta.json"), "");
    await writeFile(join(root, "alpha.json"), "");
    await mkdir(join(root, "nested"));
    assert.deepEqual((await nodeOpenCodeFileAccess.list(root)).sort(), ["alpha.json", "beta.json", "nested"]);
    assert.deepEqual(await nodeOpenCodeFileAccess.list(join(root, "missing")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
