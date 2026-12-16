import assert from "node:assert/strict";
import fsPromises, {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getOrCreateOpenCodeIdentitySecret } from "#opencode";

function defer(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function creatingSecret(args: Parameters<typeof fsPromises.open>): args is [string, number, number] {
  return typeof args[0] === "string" && args[0].endsWith("opencode-identity.key") && args[2] === 0o600;
}

test("creates and reuses a user-only OpenCode identity secret", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-secret-"));
  try {
    const first = await getOrCreateOpenCodeIdentitySecret(root);
    const second = await getOrCreateOpenCodeIdentitySecret(root);
    assert.equal(first.length, 32);
    assert.deepEqual(first, second);
    assert.deepEqual(await readFile(join(root, "opencode-identity.key")), first);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("interrupting a secret write before publication leaves no partial key and retry succeeds", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-secret-"));
  const originalOpen = fsPromises.open;
  let interrupted = false;
  const mockedOpen = context.mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await originalOpen(...args);
    if (!interrupted && creatingSecret(args)) {
      const originalWrite = handle.writeFile.bind(handle);
      context.mock.method(handle, "writeFile", async (...writeArgs: Parameters<typeof handle.writeFile>) => {
        if (interrupted) return originalWrite(...writeArgs);
        interrupted = true;
        const value = writeArgs[0];
        assert.ok(Buffer.isBuffer(value));
        await originalWrite(value.subarray(0, 8));
        throw new Error("interrupted fixture write");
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
  await assert.rejects(() => getOrCreateOpenCodeIdentitySecret(root), /interrupted fixture write/u);
  await assert.rejects(() => lstat(join(root, "opencode-identity.key")), { code: "ENOENT" });
  assert.deepEqual(await readdir(root), []);

  const secret = await getOrCreateOpenCodeIdentitySecret(root);
  assert.equal(secret.length, 32);
  assert.deepEqual(await readFile(join(root, "opencode-identity.key")), secret);
  assert.deepEqual(await readdir(root), ["opencode-identity.key"]);
});

test("concurrent secret creators converge on one restrictive key without residue", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-secret-"));
  const originalOpen = fsPromises.open;
  const entered = defer();
  const gate = defer();
  let paused = false;
  const mockedOpen = context.mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await originalOpen(...args);
    if (!paused && creatingSecret(args)) {
      paused = true;
      const originalWrite = handle.writeFile.bind(handle);
      context.mock.method(handle, "writeFile", async (...writeArgs: Parameters<typeof handle.writeFile>) => {
        entered.resolve();
        await gate.promise;
        return originalWrite(...writeArgs);
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  context.after(async () => {
    gate.resolve();
    mockedOpen.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });

  const first = getOrCreateOpenCodeIdentitySecret(root);
  await entered.promise;
  const second = await getOrCreateOpenCodeIdentitySecret(root).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  gate.resolve();
  const firstResult = await first;

  assert.ok(!("error" in second), "the second creator must read the published secret");
  assert.equal(firstResult.length, 32);
  assert.deepEqual(firstResult, second.value);
  assert.deepEqual(await readFile(join(root, "opencode-identity.key")), firstResult);
  assert.equal((await stat(join(root, "opencode-identity.key"))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(root), ["opencode-identity.key"]);
});

test("rejects broad permissions and symlinks", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-secret-"));
  try {
    const path = join(root, "opencode-identity.key");
    await getOrCreateOpenCodeIdentitySecret(root);
    await chmod(path, 0o644);
    await assert.rejects(() => getOrCreateOpenCodeIdentitySecret(root), /unsafe/u);
    await rm(path);
    await symlink(join(root, "missing"), path);
    await assert.rejects(() => getOrCreateOpenCodeIdentitySecret(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps malformed, symlinked, and permissive existing keys untouched", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-secret-"));
  const path = join(root, "opencode-identity.key");
  try {
    await writeFile(path, "", { mode: 0o600 });
    await assert.rejects(() => getOrCreateOpenCodeIdentitySecret(root), /unsafe/u);
    assert.equal((await lstat(path)).size, 0);
    assert.deepEqual(await readdir(root), ["opencode-identity.key"]);

    await rm(path);
    const target = join(root, "missing");
    await symlink(target, path);
    await assert.rejects(() => getOrCreateOpenCodeIdentitySecret(root));
    const link = await lstat(path);
    assert.ok(link.isSymbolicLink());
    assert.equal(await readlink(path), target);
    assert.deepEqual(await readdir(root), ["opencode-identity.key"]);

    await rm(path);
    const permissive = Buffer.alloc(32, 7);
    await writeFile(path, permissive, { mode: 0o644 });
    await chmod(path, 0o644);
    await assert.rejects(() => getOrCreateOpenCodeIdentitySecret(root), /unsafe/u);
    assert.equal((await stat(path)).mode & 0o777, 0o644);
    assert.deepEqual(await readFile(path), permissive);
    assert.deepEqual(await readdir(root), ["opencode-identity.key"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
