import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readT3Config } from "../scripts/t3-config-file.mjs";
import { t3StateRoot, withT3ConfigLock } from "../scripts/t3-config-lock.mjs";

const macOnly = { skip: process.platform !== "darwin" };
const helper = new URL("../scripts/t3-config-lock.mjs", import.meta.url).href;

async function lockFixture() {
  const home = await mkdtemp(join(tmpdir(), "deck-t3-lock-"));
  const root = join(home, "Library", "Application Support", "AgentDeck");
  await mkdir(root, { recursive: true, mode: 0o700 });
  return { home, root, path: join(root, "t3code-connect.lock") };
}

async function writePrivateFile(path: string, contents: string) {
  await writeFile(path, contents, { mode: 0o600 });
  await chmod(path, 0o600);
}

async function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

async function waitForFile(path: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await access(path);
      return;
    } catch {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

function fixtureProcess(code: string, home: string, args: string[] = []) {
  let stderr = "";
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, ...args], {
    env: { ...process.env, HOME: home },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode, signal) => {
      if (exitCode === 0) resolve();
      else reject(new Error(`Fixture process failed (${exitCode ?? signal}): ${stderr}`));
    });
  });
  return { child, done };
}

test("concurrent T3 setup processes wait for the lock and preserve both configuration updates", macOnly, async () => {
  const { home, path } = await lockFixture();
  const children: ReturnType<typeof spawn>[] = [];
  try {
    const first = fixtureProcess(
      `import { readFile, writeFile } from "node:fs/promises";
const { withT3ConfigLock } = await import(${JSON.stringify(helper)});
const root = process.env.HOME;
await withT3ConfigLock(async () => {
  await writeFile(root + "/entered.first", "");
  for (;;) {
    try {
      await readFile(root + "/release");
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  const statePath = root + "/state.json";
  let saved = [];
  try {
    saved = JSON.parse(await readFile(statePath, "utf8"));
  } catch {}
  await writeFile(statePath, JSON.stringify([...saved, "first"]));
});`,
      home,
    );
    children.push(first.child);
    await waitForFile(join(home, "entered.first"));

    const second = fixtureProcess(
      `import { writeFile } from "node:fs/promises";
const { withT3ConfigLock } = await import(${JSON.stringify(helper)});
try {
  await withT3ConfigLock(async () => {
    await writeFile(process.env.HOME + "/entered.second", "");
  }, { timeoutMs: 250 });
  process.exitCode = 3;
} catch (error) {
  if (!String(error?.message).includes("T3 connection is locked")) throw error;
  await writeFile(process.env.HOME + "/rejected.second", "");
}`,
      home,
    );
    children.push(second.child);
    await second.done;
    await waitForFile(join(home, "rejected.second"));
    await assert.rejects(access(join(home, "entered.second")), { code: "ENOENT" });

    await writeFile(join(home, "release"), "");
    await first.done;
    assert.deepEqual(JSON.parse(await readFile(join(home, "state.json"), "utf8")), ["first"]);

    const third = fixtureProcess(
      `import { readFile, writeFile } from "node:fs/promises";
const { withT3ConfigLock } = await import(${JSON.stringify(helper)});
await withT3ConfigLock(async () => {
  const statePath = process.env.HOME + "/state.json";
  let saved = [];
  try {
    saved = JSON.parse(await readFile(statePath, "utf8"));
  } catch {}
  await writeFile(statePath, JSON.stringify([...saved, "third"]));
});`,
      home,
    );
    children.push(third.child);
    await third.done;
    assert.deepEqual(JSON.parse(await readFile(join(home, "state.json"), "utf8")), ["first", "third"]);
    assert.equal(await readFile(path, "utf8"), "");
    assert.deepEqual(await readdir(join(home, "Library", "Application Support", "AgentDeck")), ["t3code-connect.lock"]);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  }
});

test("T3 lock times out while held and recovers immediately after the holder is SIGKILLed", macOnly, async () => {
  const { home, root, path } = await lockFixture();
  const marker = join(home, "holder-entered");
  const live = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { writeFile } from "node:fs/promises";
const { withT3ConfigLock } = await import(${JSON.stringify(helper)});
await withT3ConfigLock(async () => {
  await writeFile(process.env.HOLD_MARKER, "");
  await new Promise(() => {});
});`,
    ],
    { env: { ...process.env, HOME: home, HOLD_MARKER: marker }, stdio: "ignore" },
  );
  try {
    await waitForFile(marker);
    const lockInfo = await stat(path);
    assert.equal(lockInfo.isFile(), true);
    assert.equal(lockInfo.mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(path, "utf8")).pid, live.pid);

    await withHome(home, async () => {
      let entered = false;
      await assert.rejects(
        withT3ConfigLock(
          async () => {
            entered = true;
          },
          { timeoutMs: 250 },
        ),
        /T3 connection is locked/u,
      );
      assert.equal(entered, false);
    });
    assert.equal(JSON.parse(await readFile(path, "utf8")).pid, live.pid);

    const closed = new Promise<void>((resolve) => live.once("close", () => resolve()));
    live.kill("SIGKILL");
    await closed;
    const started = Date.now();
    await withHome(home, async () => {
      let entered = false;
      await withT3ConfigLock(
        async () => {
          entered = true;
        },
        { timeoutMs: 5000 },
      );
      assert.equal(entered, true);
    });
    assert.ok(Date.now() - started < 3000, "a killed holder must not leave a stale lock");
    assert.equal(await readFile(path, "utf8"), "");
    assert.deepEqual(await readdir(root), ["t3code-connect.lock"]);
  } finally {
    live.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  }
});

test("T3 lock rejects symlinks, FIFOs, permissive and foreign-owned lock paths", macOnly, async () => {
  const { home, path } = await lockFixture();
  const target = join(home, "lock-target.json");
  const realGetuid = process.getuid!;
  const originalGetuid = realGetuid.bind(process);
  try {
    const update = async () => {
      throw new Error("update must not run");
    };

    await writePrivateFile(target, "target");
    await symlink(target, path);
    await withHome(home, async () => {
      await assert.rejects(withT3ConfigLock(update, { timeoutMs: 500 }), /Unsafe T3 connection lock/u);
    });
    assert.equal((await lstat(path)).isSymbolicLink(), true);
    assert.equal(await readFile(target, "utf8"), "target");
    await rm(path, { force: true });

    execFileSync("/usr/bin/mkfifo", [path]);
    await withHome(home, async () => {
      await assert.rejects(withT3ConfigLock(update, { timeoutMs: 500 }), /Unsafe T3 connection lock/u);
    });
    assert.equal((await stat(path)).isFIFO(), true);
    await rm(path, { force: true });

    await writePrivateFile(path, "");
    await chmod(path, 0o644);
    await withHome(home, async () => {
      await assert.rejects(withT3ConfigLock(update, { timeoutMs: 500 }), /Unsafe T3 connection lock/u);
    });
    await chmod(path, 0o600);

    process.getuid = (() => originalGetuid() + 1) as typeof process.getuid;
    await withHome(home, async () => {
      await assert.rejects(withT3ConfigLock(update, { timeoutMs: 500 }), /Unsafe T3 connection lock/u);
    });
    process.getuid = realGetuid;

    await withHome(home, async () => {
      let entered = false;
      await withT3ConfigLock(async () => {
        entered = true;
      });
      assert.equal(entered, true);
    });
  } finally {
    process.getuid = realGetuid;
    await rm(home, { recursive: true, force: true });
  }
});

test("T3 config reader rejects FIFOs and oversized files without blocking", macOnly, async () => {
  const { home, root } = await lockFixture();
  try {
    const fifoConfig = join(root, "fifo-config.json");
    execFileSync("/usr/bin/mkfifo", [fifoConfig]);
    await assert.rejects(readT3Config(fifoConfig), /Unprotected configuration/u);
    const oversizedConfig = join(root, "oversized-config.json");
    await writePrivateFile(oversizedConfig, JSON.stringify({ payload: "x".repeat(17_000) }));
    await assert.rejects(readT3Config(oversizedConfig), /Unprotected configuration/u);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("t3StateRoot prefers AgentDeck when both AgentDeck and CodexDeck exist", macOnly, async () => {
  const { home, root } = await lockFixture();
  try {
    await mkdir(join(home, "Library", "Application Support", "CodexDeck"), { recursive: true });
    await withHome(home, async () => {
      assert.equal(t3StateRoot(), root);
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
