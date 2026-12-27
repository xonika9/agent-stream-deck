import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  access,
  chmod,
  link,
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

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function childPids(parentPid: number): number[] {
  const output = execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
  return output
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter((parts) => parts.length >= 2 && Number(parts[1]) === parentPid)
    .map((parts) => Number(parts[0]))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

async function waitForChildPid(parentPid: number, timeoutMs = 10_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [pid] = childPids(parentPid);
    if (pid !== undefined) return pid;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for child of ${parentPid}`);
    await delay(10);
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForPidExit(pid: number, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (pidAlive(pid)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for PID ${pid} to exit`);
    await delay(10);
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

test("T3 lock rejects a hardlink without truncating the linked target", macOnly, async () => {
  const { home, root, path } = await lockFixture();
  try {
    const configPath = join(root, "t3code.json");
    const config = JSON.stringify({ environment: { baseUrl: "http://127.0.0.1:1" }, keep: "target" });
    await writePrivateFile(configPath, config);
    await link(configPath, path);
    assert.equal((await stat(path)).nlink, 2);

    await withHome(home, async () => {
      await assert.rejects(
        withT3ConfigLock(
          async () => {
            throw new Error("update must not run");
          },
          { timeoutMs: 500 },
        ),
        /Unsafe T3 connection lock/u,
      );
    });
    assert.equal(await readFile(configPath, "utf8"), config);
    assert.equal(await readFile(path, "utf8"), config);
    assert.equal((await stat(configPath)).nlink, 2);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("T3 lock rejects oversized and unknown-content lock files without truncating them", macOnly, async () => {
  const { home, path } = await lockFixture();
  try {
    const oversized = `{"pid":1,"pad":"${"x".repeat(1200)}"}`;
    assert.ok(Buffer.byteLength(oversized) > 1024);
    await writePrivateFile(path, oversized);
    await withHome(home, async () => {
      await assert.rejects(
        withT3ConfigLock(
          async () => {
            throw new Error("update must not run");
          },
          { timeoutMs: 500 },
        ),
        /Unsafe T3 connection lock/u,
      );
    });
    assert.equal(await readFile(path, "utf8"), oversized);
    await rm(path, { force: true });

    for (const content of ["not-json\n", "[]", JSON.stringify({ pid: 1, token: "bad" }), "   \n"]) {
      await writePrivateFile(path, content);
      await withHome(home, async () => {
        await assert.rejects(
          withT3ConfigLock(
            async () => {
              throw new Error("update must not run");
            },
            { timeoutMs: 500 },
          ),
          /Unsafe T3 connection lock/u,
        );
      });
      assert.equal(await readFile(path, "utf8"), content);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("T3 lock respects a live legacy PID+token owner until it exits", macOnly, async () => {
  const { home, path } = await lockFixture();
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const closed = new Promise<void>((resolve) => holder.once("close", () => resolve()));
  const waiterMarker = join(home, "entered.legacy");
  try {
    const legacy = JSON.stringify({ pid: holder.pid, token: "a".repeat(32) });
    await writePrivateFile(path, legacy);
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
    assert.equal(await readFile(path, "utf8"), legacy);

    const waiter = fixtureProcess(
      `import { writeFile } from "node:fs/promises";
const { withT3ConfigLock } = await import(${JSON.stringify(helper)});
await withT3ConfigLock(async () => {
  await writeFile(process.env.HOME + "/entered.legacy", "");
}, { timeoutMs: 5000 });`,
      home,
    );
    try {
      await delay(200);
      await assert.rejects(access(waiterMarker), { code: "ENOENT" });
      assert.equal(await readFile(path, "utf8"), legacy);

      holder.kill("SIGKILL");
      await closed;
      await waiter.done;
      await access(waiterMarker);
      assert.equal(await readFile(path, "utf8"), "");
    } finally {
      waiter.child.kill("SIGKILL");
    }
  } finally {
    holder.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  }
});

test("killing the lock helper does not release the parent's flock during update", macOnly, async () => {
  const { home, path } = await lockFixture();
  const marker = join(home, "entered.holder");
  const release = join(home, "release.holder");
  const holder = fixtureProcess(
    `import { readFile, writeFile } from "node:fs/promises";
const { withT3ConfigLock } = await import(${JSON.stringify(helper)});
await withT3ConfigLock(async () => {
  await writeFile(process.env.HOME + "/entered.holder", "");
  for (;;) {
    try {
      await readFile(process.env.HOME + "/release.holder");
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
});`,
    home,
  );
  let helperPid: number | undefined;
  try {
    await waitForFile(marker);
    helperPid = await waitForChildPid(holder.child.pid!);
    process.kill(helperPid, "SIGKILL");
    await waitForPidExit(helperPid);
    helperPid = undefined;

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
    assert.equal(JSON.parse(await readFile(path, "utf8")).pid, holder.child.pid);

    await writeFile(release, "");
    await holder.done;
    assert.equal(await readFile(path, "utf8"), "");

    await withHome(home, async () => {
      let entered = false;
      await withT3ConfigLock(async () => {
        entered = true;
      });
      assert.equal(entered, true);
    });
  } finally {
    holder.child.kill("SIGKILL");
    if (helperPid !== undefined) {
      try {
        process.kill(helperPid, "SIGKILL");
      } catch {}
    }
    await rm(home, { recursive: true, force: true });
  }
});

test("killing a waiting parent stops its lock helper promptly", macOnly, async () => {
  const { home, path } = await lockFixture();
  const marker = join(home, "entered.holder");
  const release = join(home, "release.holder");
  const waiterMarker = join(home, "entered.waiter");
  const holder = fixtureProcess(
    `import { readFile, writeFile } from "node:fs/promises";
const { withT3ConfigLock } = await import(${JSON.stringify(helper)});
await withT3ConfigLock(async () => {
  await writeFile(process.env.HOME + "/entered.holder", "");
  for (;;) {
    try {
      await readFile(process.env.HOME + "/release.holder");
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
});`,
    home,
  );
  let waiter: ReturnType<typeof fixtureProcess> | undefined;
  let waiterHelperPid: number | undefined;
  try {
    await waitForFile(marker);
    const startedWaiter = fixtureProcess(
      `import { writeFile } from "node:fs/promises";
const { withT3ConfigLock } = await import(${JSON.stringify(helper)});
await withT3ConfigLock(async () => {
  await writeFile(process.env.HOME + "/entered.waiter", "");
}, { timeoutMs: 30000 });`,
      home,
    );
    waiter = startedWaiter;
    startedWaiter.done.catch(() => {});
    waiterHelperPid = await waitForChildPid(startedWaiter.child.pid!);
    await assert.rejects(access(waiterMarker), { code: "ENOENT" });

    const killedAt = Date.now();
    startedWaiter.child.kill("SIGKILL");
    await new Promise<void>((resolve) => startedWaiter.child.once("close", () => resolve()));
    await waitForPidExit(waiterHelperPid, 2000);
    waiterHelperPid = undefined;
    assert.ok(Date.now() - killedAt < 2000, "waiting helper must exit promptly after its parent dies");
    assert.equal(JSON.parse(await readFile(path, "utf8")).pid, holder.child.pid);

    await writeFile(release, "");
    await holder.done;
    assert.equal(await readFile(path, "utf8"), "");
  } finally {
    holder.child.kill("SIGKILL");
    waiter?.child.kill("SIGKILL");
    if (waiterHelperPid !== undefined) {
      try {
        process.kill(waiterHelperPid, "SIGKILL");
      } catch {}
    }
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
