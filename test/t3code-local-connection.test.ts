import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import fsPromises, { chmod, link, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  asRecord,
  defaultT3ConfigPath,
  defaultT3RuntimePath,
  readLocalConnection,
  readLocalEnvironmentId,
  readPrivateConfig,
  validateLocalRuntime,
} from "../src/t3code/local-connection.js";

function exactJsonPayload(base: Record<string, unknown>, targetBytes: number): string {
  const empty = JSON.stringify({ ...base, pad: "" });
  const paddingLength = targetBytes - Buffer.byteLength(empty, "utf8");
  assert.ok(paddingLength >= 0);
  const payload = JSON.stringify({ ...base, pad: "x".repeat(paddingLength) });
  assert.equal(Buffer.byteLength(payload, "utf8"), targetBytes);
  return payload;
}

async function withForeignUid(run: () => Promise<void>): Promise<void> {
  const original = process.getuid;
  assert.ok(original);
  const foreignUid = original() + 1;
  process.getuid = () => foreignUid;
  try {
    await run();
  } finally {
    process.getuid = original;
  }
}

test("asRecord accepts plain objects and rejects non-object values", () => {
  assert.deepEqual(asRecord({}), {});
  assert.deepEqual(asRecord({ ok: true }), { ok: true });
  for (const invalid of [null, undefined, [], "text", 42, true]) {
    assert.throws(() => asRecord(invalid), { message: "Invalid object" });
  }
});

test("readPrivateConfig accepts owner-only regular files up to 16 KiB", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-private-config-"));
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const configPath = join(root, "t3code.json");
  const expected = { origin: "http://127.0.0.1:3773", token: "fixture-token" };
  await writeFile(configPath, JSON.stringify(expected), { mode: 0o600 });
  await chmod(configPath, 0o600);
  assert.deepEqual(await readPrivateConfig(configPath), expected);

  await chmod(configPath, 0o400);
  assert.deepEqual(await readPrivateConfig(configPath), expected);

  await chmod(configPath, 0o600);
  const exactLimit = exactJsonPayload(expected, 16_384);
  await writeFile(configPath, exactLimit, { mode: 0o600 });
  await chmod(configPath, 0o600);
  const parsed = await readPrivateConfig(configPath);
  assert.equal(parsed.origin, expected.origin);
  assert.equal(parsed.token, expected.token);
});

test("readPrivateConfig rejects symlinks, hardlinks, group/other permissions, foreign owner, directories, non-objects, and oversized payloads", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-private-guards-"));
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const payload = JSON.stringify({ origin: "http://127.0.0.1:3773", token: "fixture-token" });

  // Symlink (O_NOFOLLOW)
  const target = join(root, "target.json");
  const symlinkPath = join(root, "symlink.json");
  await writeFile(target, payload, { mode: 0o600 });
  await chmod(target, 0o600);
  await symlink(target, symlinkPath);
  await assert.rejects(() => readPrivateConfig(symlinkPath));

  // Hardlink (nlink > 1)
  const hardlinkPath = join(root, "hardlink.json");
  await link(target, hardlinkPath);
  assert.equal((await stat(target)).nlink, 2);
  await assert.rejects(() => readPrivateConfig(target), { message: "Unprotected configuration" });
  await assert.rejects(() => readPrivateConfig(hardlinkPath), { message: "Unprotected configuration" });

  // Group and world permission bits (mode & 0o077 !== 0)
  const modePath = join(root, "mode.json");
  await writeFile(modePath, payload, { mode: 0o600 });
  for (const unsafeMode of [0o640, 0o604, 0o644, 0o610, 0o601]) {
    await chmod(modePath, unsafeMode);
    await assert.rejects(() => readPrivateConfig(modePath), { message: "Unprotected configuration" });
  }

  // Foreign uid
  await chmod(modePath, 0o600);
  await withForeignUid(async () => {
    await assert.rejects(() => readPrivateConfig(modePath), { message: "Unprotected configuration" });
  });

  // Directory
  const dirPath = join(root, "dir.json");
  await mkdir(dirPath, { mode: 0o700 });
  await assert.rejects(() => readPrivateConfig(dirPath), { message: "Unprotected configuration" });

  // Oversized (exact 16,385 bytes and multi-byte UTF-8 under 16,384 chars but over 16,384 bytes)
  const overLimitPath = join(root, "oversized.json");
  await writeFile(overLimitPath, exactJsonPayload({ origin: "http://127.0.0.1:3773", token: "t" }, 16_385), {
    mode: 0o600,
  });
  await chmod(overLimitPath, 0o600);
  await assert.rejects(() => readPrivateConfig(overLimitPath), { message: "Unprotected configuration" });

  const multibyte = JSON.stringify({ note: "é".repeat(9_000) });
  assert.ok(multibyte.length < 16_384 && Buffer.byteLength(multibyte, "utf8") > 16_384);
  await writeFile(overLimitPath, multibyte, { mode: 0o600 });
  await chmod(overLimitPath, 0o600);
  await assert.rejects(() => readPrivateConfig(overLimitPath), { message: "Unprotected configuration" });

  // Non-object JSON roots and malformed JSON
  for (const raw of ["null", "[]", '"scalar"', "42"]) {
    await writeFile(modePath, raw, { mode: 0o600 });
    await chmod(modePath, 0o600);
    await assert.rejects(() => readPrivateConfig(modePath), { message: "Invalid object" });
  }
  await writeFile(modePath, "{invalid", { mode: 0o600 });
  await chmod(modePath, 0o600);
  await assert.rejects(() => readPrivateConfig(modePath), SyntaxError);
});

test("readPrivateConfig rejects a FIFO without hanging", {
  skip: process.platform === "win32" ? "POSIX FIFO test" : false,
  timeout: 5_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-private-fifo-"));
  const fifoPath = join(root, "t3code.json");
  let writer: Awaited<ReturnType<typeof fsPromises.open>> | undefined;
  context.after(async () => {
    await writer?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  execFileSync("/usr/bin/mkfifo", [fifoPath]);
  await chmod(fifoPath, 0o600);

  await assert.rejects(() => readPrivateConfig(fifoPath), { message: "Unprotected configuration" });

  writer = await fsPromises.open(fifoPath, constants.O_RDWR | constants.O_NONBLOCK);
  await assert.rejects(() => readPrivateConfig(fifoPath), { message: "Unprotected configuration" });
});

test("readPrivateConfig stops reading at 16,385 bytes when a file grows after stat", {
  skip: process.platform === "win32" ? "POSIX file descriptor test" : false,
  timeout: 5_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-private-grow-"));
  const configPath = join(root, "t3code.json");
  await writeFile(configPath, '{"a":1}', { mode: 0o600 });
  await chmod(configPath, 0o600);

  const originalOpen = fsPromises.open;
  let totalBytesRead = 0;
  let closed = false;
  const openMock = context.mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await originalOpen(...args);
    if (args[0] === configPath) {
      const originalStat = handle.stat.bind(handle);
      let grew = false;
      context.mock.method(handle, "stat", async (...statArgs: Parameters<typeof handle.stat>) => {
        const info = await originalStat(...statArgs);
        if (!grew) {
          grew = true;
          await fsPromises.appendFile(configPath, " ".repeat(20_000));
        }
        return info;
      });
      const originalRead = handle.read.bind(handle);
      context.mock.method(
        handle,
        "read",
        async (buffer: Buffer, offset?: number | null, length?: number | null, position?: number | null) => {
          const result = await originalRead(buffer, offset, length, position);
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
    openMock.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });

  await assert.rejects(() => readPrivateConfig(configPath), { message: "Unprotected configuration" });
  assert.equal(totalBytesRead, 16_385);
  assert.equal(closed, true);
});

test("validateLocalRuntime accepts loopback IPv4/IPv6 origins, valid tokens, and live PIDs", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-runtime-valid-"));
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const runtimePath = join(root, "server-runtime.json");
  for (const origin of ["http://127.0.0.1:3773", "http://[::1]:3773"]) {
    const token = `${"a".repeat(8190)}==`;
    await writeFile(runtimePath, JSON.stringify({ version: 1, origin, pid: process.pid }));
    const result = await validateLocalRuntime({ origin, token }, runtimePath);
    assert.deepEqual(result, { origin, token, pid: process.pid });
  }

  const maxSizeRuntime = exactJsonPayload({ version: 1, origin: "http://127.0.0.1:3773", pid: process.pid }, 16_384);
  await writeFile(runtimePath, maxSizeRuntime);
  assert.deepEqual(
    await validateLocalRuntime({ origin: "http://127.0.0.1:3773", token: "tok_1.~+/-==" }, runtimePath),
    {
      origin: "http://127.0.0.1:3773",
      token: "tok_1.~+/-==",
      pid: process.pid,
    },
  );
});

test("validateLocalRuntime rejects non-loopback origins, malformed URLs, and invalid tokens", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-runtime-origin-"));
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const runtimePath = join(root, "server-runtime.json");
  await writeFile(runtimePath, JSON.stringify({ version: 1, origin: "http://127.0.0.1:3773", pid: process.pid }));

  for (const nonString of [undefined, null, 3773, {}]) {
    await assert.rejects(() => validateLocalRuntime({ origin: nonString, token: "valid" }, runtimePath), {
      message: "Invalid origin",
    });
  }

  await assert.rejects(() => validateLocalRuntime({ origin: "not-a-url", token: "valid" }, runtimePath), TypeError);

  for (const badOrigin of [
    "https://127.0.0.1:3773",
    "ws://127.0.0.1:3773",
    "http://localhost:3773",
    "http://0.0.0.0:3773",
    "http://127.0.0.2:3773",
    "http://example.com:3773",
    "http://127.0.0.1:3773/",
    "http://127.0.0.1:3773/api",
    "http://127.0.0.1:3773?a=1",
    "http://127.0.0.1:3773#frag",
    "http://user:pass@127.0.0.1:3773",
    "http://127.0.0.1:80",
  ]) {
    await assert.rejects(() => validateLocalRuntime({ origin: badOrigin, token: "valid" }, runtimePath), {
      message: "Only loopback origins are supported",
    });
  }

  for (const badToken of [undefined, null, 123, "", "has space", "line\nbreak", "a".repeat(8193), "a===", "a=b"]) {
    await assert.rejects(
      () => validateLocalRuntime({ origin: "http://127.0.0.1:3773", token: badToken }, runtimePath),
      { message: "Invalid token" },
    );
  }
});

test("validateLocalRuntime rejects unsafe runtime files, invalid version, mismatched origin, and invalid or dead PIDs", {
  skip: process.platform === "win32",
  timeout: 5_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-runtime-guards-"));
  let fifoWriter: Awaited<ReturnType<typeof fsPromises.open>> | undefined;
  context.after(async () => {
    await fifoWriter?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  const config = { origin: "http://127.0.0.1:3773", token: "valid-token" };
  const killCalls: Array<[number, string | number | undefined]> = [];
  let killBehavior: ((pid: number, signal?: string | number) => true) | undefined;
  const killMock = context.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    killCalls.push([pid, signal]);
    if (killBehavior) return killBehavior(pid, signal);
    return true;
  });

  try {
    // Symlink
    const target = join(root, "target-runtime.json");
    const symlinkPath = join(root, "symlink-runtime.json");
    await writeFile(target, JSON.stringify({ version: 1, origin: config.origin, pid: 1234 }));
    await symlink(target, symlinkPath);
    await assert.rejects(() => validateLocalRuntime(config, symlinkPath));
    assert.deepEqual(killCalls, []);

    // FIFO without hanging
    const fifoPath = join(root, "fifo-runtime.json");
    execFileSync("/usr/bin/mkfifo", [fifoPath]);
    await chmod(fifoPath, 0o600);
    await assert.rejects(() => validateLocalRuntime(config, fifoPath), { message: "Invalid runtime" });
    fifoWriter = await fsPromises.open(fifoPath, constants.O_RDWR | constants.O_NONBLOCK);
    await assert.rejects(() => validateLocalRuntime(config, fifoPath), { message: "Invalid runtime" });
    assert.deepEqual(killCalls, []);

    // Directory
    const dirPath = join(root, "dir-runtime.json");
    await mkdir(dirPath);
    await assert.rejects(() => validateLocalRuntime(config, dirPath), { message: "Invalid runtime" });
    assert.deepEqual(killCalls, []);

    // Oversized (16,385 bytes)
    const runtimePath = join(root, "server-runtime.json");
    await writeFile(runtimePath, exactJsonPayload({ version: 1, origin: config.origin, pid: 1234 }, 16_385));
    await assert.rejects(() => validateLocalRuntime(config, runtimePath), { message: "Invalid runtime" });
    assert.deepEqual(killCalls, []);

    // Foreign uid
    await writeFile(runtimePath, JSON.stringify({ version: 1, origin: config.origin, pid: 1234 }));
    await withForeignUid(async () => {
      await assert.rejects(() => validateLocalRuntime(config, runtimePath), { message: "Invalid runtime" });
    });
    assert.deepEqual(killCalls, []);

    // Non-object runtime JSON
    await writeFile(runtimePath, "[]");
    await assert.rejects(() => validateLocalRuntime(config, runtimePath), { message: "Invalid object" });
    assert.deepEqual(killCalls, []);

    // Invalid version and mismatched origin
    for (const badRuntime of [
      { origin: config.origin, pid: 1234 },
      { version: 0, origin: config.origin, pid: 1234 },
      { version: 2, origin: config.origin, pid: 1234 },
      { version: "1", origin: config.origin, pid: 1234 },
      { version: 1, origin: "http://127.0.0.1:9999", pid: 1234 },
    ]) {
      await writeFile(runtimePath, JSON.stringify(badRuntime));
      await assert.rejects(() => validateLocalRuntime(config, runtimePath), { message: "Invalid runtime" });
    }
    assert.deepEqual(killCalls, []);

    // Out-of-range and non-integer PIDs never reach process.kill
    for (const badPid of [0, -1, 1.5, "123", true, null, 2_147_483_648]) {
      await writeFile(runtimePath, JSON.stringify({ version: 1, origin: config.origin, pid: badPid }));
      await assert.rejects(() => validateLocalRuntime(config, runtimePath), { message: "Invalid runtime" });
    }
    assert.deepEqual(killCalls, []);

    // Boundary PIDs 1 and 2,147,483,647 reach process.kill(pid, 0)
    await writeFile(runtimePath, JSON.stringify({ version: 1, origin: config.origin, pid: 1 }));
    assert.equal((await validateLocalRuntime(config, runtimePath)).pid, 1);
    await writeFile(runtimePath, JSON.stringify({ version: 1, origin: config.origin, pid: 2_147_483_647 }));
    assert.equal((await validateLocalRuntime(config, runtimePath)).pid, 2_147_483_647);
    assert.deepEqual(killCalls, [
      [1, 0],
      [2_147_483_647, 0],
    ]);

    // Dead PID propagates ESRCH from process.kill(pid, 0)
    killBehavior = () => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    };
    await writeFile(runtimePath, JSON.stringify({ version: 1, origin: config.origin, pid: 4242 }));
    await assert.rejects(() => validateLocalRuntime(config, runtimePath), { code: "ESRCH" });
  } finally {
    killMock.mock.restore();
  }
});

test("readLocalEnvironmentId trims valid IDs and returns undefined for malformed or unsafe files", {
  skip: process.platform === "win32",
  timeout: 5_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-env-id-"));
  let fifoWriter: Awaited<ReturnType<typeof fsPromises.open>> | undefined;
  context.after(async () => {
    await fifoWriter?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  const runtimePath = join(root, "server-runtime.json");
  const envIdPath = join(root, "environment-id");

  // Missing file
  assert.equal(await readLocalEnvironmentId(runtimePath), undefined);

  // Valid trimmed and exact 128-character boundary
  await writeFile(envIdPath, "  env-123-ABC\n");
  assert.equal(await readLocalEnvironmentId(runtimePath), "env-123-ABC");

  const maxId = "a".repeat(128);
  await writeFile(envIdPath, maxId);
  assert.equal(await readLocalEnvironmentId(runtimePath), maxId);

  // Exact 1,024-byte file with valid trimmed ID passes; 1,025 bytes fails.
  const paddedMax = `${"env-ok".padEnd(1024, " ")}`;
  assert.equal(Buffer.byteLength(paddedMax, "utf8"), 1024);
  await writeFile(envIdPath, paddedMax);
  assert.equal(await readLocalEnvironmentId(runtimePath), "env-ok");

  await writeFile(envIdPath, `${paddedMax} `);
  assert.equal(await readLocalEnvironmentId(runtimePath), undefined);

  // Malformed or overlong IDs
  for (const badId of ["", "   \n", "a".repeat(129), "env_bad", "env with space", "env/123"]) {
    await writeFile(envIdPath, badId);
    assert.equal(await readLocalEnvironmentId(runtimePath), undefined);
  }

  // Foreign uid
  await writeFile(envIdPath, "env-valid");
  await withForeignUid(async () => {
    assert.equal(await readLocalEnvironmentId(runtimePath), undefined);
  });

  // Symlink
  const target = join(root, "real-env-id");
  await writeFile(target, "env-valid");
  await rm(envIdPath);
  await symlink(target, envIdPath);
  assert.equal(await readLocalEnvironmentId(runtimePath), undefined);

  // Directory
  await rm(envIdPath);
  await mkdir(envIdPath);
  assert.equal(await readLocalEnvironmentId(runtimePath), undefined);

  // FIFO without hanging
  await rm(envIdPath, { recursive: true });
  execFileSync("/usr/bin/mkfifo", [envIdPath]);
  await chmod(envIdPath, 0o600);
  assert.equal(await readLocalEnvironmentId(runtimePath), undefined);
  fifoWriter = await fsPromises.open(envIdPath, constants.O_RDWR | constants.O_NONBLOCK);
  assert.equal(await readLocalEnvironmentId(runtimePath), undefined);
});

test("readLocalConnection reads explicit and default paths inside an isolated HOME and rejects unsafe config before probing runtime", {
  skip: process.platform !== "darwin",
}, async (context) => {
  const home = await mkdtemp(join(tmpdir(), "deck-t3-local-conn-"));
  const previousHome = process.env.HOME;
  context.after(async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  process.env.HOME = home;
  const configPath = defaultT3ConfigPath();
  const runtimePath = defaultT3RuntimePath();
  assert.equal(configPath, join(home, "Library", "Application Support", "AgentDeck", "t3code.json"));
  assert.equal(runtimePath, join(home, ".t3", "userdata", "server-runtime.json"));

  await mkdir(join(home, "Library", "Application Support", "AgentDeck"), { recursive: true });
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });

  const origin = "http://127.0.0.1:3773";
  const token = "fixture-local-token";
  await writeFile(configPath, JSON.stringify({ origin, token }), { mode: 0o600 });
  await chmod(configPath, 0o600);
  await writeFile(runtimePath, JSON.stringify({ version: 1, origin, pid: process.pid }));

  assert.deepEqual(await readLocalConnection(), { origin, token, pid: process.pid });

  const explicitConfig = join(home, "explicit-config.json");
  const explicitRuntime = join(home, "explicit-runtime.json");
  await writeFile(explicitConfig, JSON.stringify({ origin: "http://[::1]:4000", token: "explicit-token" }), {
    mode: 0o600,
  });
  await chmod(explicitConfig, 0o600);
  await writeFile(explicitRuntime, JSON.stringify({ version: 1, origin: "http://[::1]:4000", pid: process.pid }));
  assert.deepEqual(await readLocalConnection({ configPath: explicitConfig, runtimePath: explicitRuntime }), {
    origin: "http://[::1]:4000",
    token: "explicit-token",
    pid: process.pid,
  });

  // Unsafe config fails before runtime probe.
  const killCalls: number[] = [];
  const killMock = context.mock.method(process, "kill", (pid: number) => {
    killCalls.push(pid);
    return true;
  });
  try {
    await chmod(explicitConfig, 0o640);
    await assert.rejects(() => readLocalConnection({ configPath: explicitConfig, runtimePath: explicitRuntime }), {
      message: "Unprotected configuration",
    });
    assert.deepEqual(killCalls, []);
  } finally {
    killMock.mock.restore();
  }
});
