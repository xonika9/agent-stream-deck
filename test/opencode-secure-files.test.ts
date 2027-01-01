import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import fsPromises, {
  appendFile,
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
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

test("rejects a FIFO without hanging", {
  skip: process.platform === "win32" ? "POSIX FIFO test" : false,
  timeout: 5_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "opencode-files-"));
  const fifoPath = join(root, "service.json");
  let writer: Awaited<ReturnType<typeof fsPromises.open>> | undefined;
  context.after(async () => {
    await writer?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  execFileSync("/usr/bin/mkfifo", [fifoPath]);
  await chmod(fifoPath, 0o600);

  await assert.rejects(
    () => nodeOpenCodeFileAccess.readSecure(fifoPath, 1024, process.getuid?.()),
    UnsafeOpenCodeFileError,
  );

  writer = await fsPromises.open(fifoPath, constants.O_RDWR | constants.O_NONBLOCK);
  await assert.rejects(
    () => nodeOpenCodeFileAccess.readSecure(fifoPath, 1024, process.getuid?.()),
    UnsafeOpenCodeFileError,
  );

  assert.ok((await lstat(fifoPath)).isFIFO());
});

test("stops reading at limit + 1 bytes and rejects when a private file grows after stat", {
  skip: process.platform === "win32" ? "POSIX permissions test" : false,
  timeout: 5_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "opencode-files-"));
  const path = join(root, "settings.json");
  await writeFile(path, "0123456789", { mode: 0o600 });

  const originalOpen = fsPromises.open;
  let readFileCalls = 0;
  let totalBytesRead = 0;
  let closed = false;
  const mockedOpen = context.mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await originalOpen(...args);
    if (args[0] === path) {
      const originalStat = handle.stat.bind(handle);
      let grew = false;
      context.mock.method(handle, "stat", async (...statArgs: Parameters<typeof handle.stat>) => {
        const info = await originalStat(...statArgs);
        if (!grew) {
          grew = true;
          await appendFile(path, Buffer.alloc(1024, 0x78));
        }
        return info;
      });
      const originalReadFile = handle.readFile.bind(handle);
      context.mock.method(handle, "readFile", async (...readFileArgs: Parameters<typeof handle.readFile>) => {
        readFileCalls += 1;
        return originalReadFile(...readFileArgs);
      });
      const originalRead = handle.read.bind(handle);
      context.mock.method(
        handle,
        "read",
        async (buffer: Buffer, offset?: number | null, length?: number | null, position?: number | null) => {
          const capped = typeof length === "number" ? Math.min(length, 8) : length;
          const result = await originalRead(buffer, offset, capped, position);
          totalBytesRead += result.bytesRead;
          return result;
        },
      );
      const originalClose = handle.close.bind(handle);
      context.mock.method(handle, "close", async () => {
        closed = true;
        return originalClose();
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  context.after(async () => {
    mockedOpen.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });

  await assert.rejects(() => nodeOpenCodeFileAccess.readSecure(path, 16, process.getuid?.()), UnsafeOpenCodeFileError);
  assert.equal(readFileCalls, 0);
  assert.equal(totalBytesRead, 17);
  assert.equal(closed, true);
});
