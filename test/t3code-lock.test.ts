import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readT3Config } from "../scripts/t3-config-file.mjs";
import { t3StateRoot, withT3ConfigLock } from "../scripts/t3-config-lock.mjs";

const macOnly = { skip: process.platform !== "darwin" };
const TOKEN_A = "a".repeat(32);
const TOKEN_B = "b".repeat(32);

function lockContents(pid: number, token: string) {
  return JSON.stringify({ pid, token });
}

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

async function assertLockedWithoutRunning(t: TestContext, update: () => Promise<void>) {
  let state: "pending" | "fulfilled" | "rejected" = "pending";
  const pending = withT3ConfigLock(update);
  pending.then(
    () => {
      state = "fulfilled";
    },
    () => {
      state = "rejected";
    },
  );
  for (let i = 0; state === "pending" && i < 200; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(500);
  }
  assert.notEqual(state, "pending", "contended lock did not settle within the simulated deadline");
  await assert.rejects(pending, /T3 connection is locked/);
}

test("concurrent T3 setup processes preserve both configuration updates", {
  skip: process.platform !== "darwin",
}, async () => {
  const home = await mkdtemp(join(tmpdir(), "deck-t3-lock-"));
  const helper = new URL("../scripts/t3-config-lock.mjs", import.meta.url).href;
  // The fixture records a refused lock attempt, so the test waits for real contention instead of a fixed delay.
  const code = `import fsp,{readFile,writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {homedir} from 'node:os';
const root=homedir(), id=process.argv[1];
const open=fsp.open;
fsp.open=async(...args)=>{try{return await open(...args)}catch(error){if(error.code==='EEXIST')await writeFile(root+'/contended.'+id,'');throw error}};
syncBuiltinESMExports();
const {withT3ConfigLock}=await import(${JSON.stringify(helper)});
await withT3ConfigLock(async()=>{
 await writeFile(root+'/entered.'+id,'');
 const path=root+'/state.json';
 let saved=[];try{saved=JSON.parse(await readFile(path,'utf8'))}catch{}
 if(id==='first')for(;;){try{await readFile(root+'/release');break}catch{await new Promise(r=>setTimeout(r,10))}}
 await writeFile(path,JSON.stringify([...saved,id]));
});`;
  const children: ReturnType<typeof spawn>[] = [];
  const launch = (id: string) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, id], {
      env: { ...process.env, HOME: home },
      stdio: "ignore",
    });
    children.push(child);
    return new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("Fixture process failed"))));
    });
  };
  const waitFor = async (file: string) => {
    const deadline = Date.now() + 15000;
    for (;;) {
      try {
        await access(join(home, file));
        return;
      } catch {
        if (Date.now() >= deadline) throw new Error("Fixture startup timed out");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  };
  try {
    const first = launch("first");
    await waitFor("entered.first");
    const second = launch("second");
    await waitFor("contended.second");
    await assert.rejects(access(join(home, "entered.second")), { code: "ENOENT" });
    await writeFile(join(home, "release"), "");
    await Promise.all([first, second]);
    assert.deepEqual(JSON.parse(await readFile(join(home, "state.json"), "utf8")), ["first", "second"]);
  } finally {
    for (const child of children) child.kill();
    await rm(home, { recursive: true, force: true });
  }
});

test("stale T3 lock from a dead owner is reclaimed with recorded ownership", macOnly, async () => {
  const { home, path } = await lockFixture();
  const deadPid = 424242;
  await writePrivateFile(path, lockContents(deadPid, TOKEN_A));
  const originalKill = process.kill;
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid === deadPid) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    return originalKill(pid, signal);
  }) as typeof process.kill;
  try {
    await withHome(home, async () => {
      let observed: { pid?: unknown; token?: unknown } = {};
      await withT3ConfigLock(async () => {
        observed = JSON.parse(await readFile(path, "utf8"));
        assert.equal((await stat(path)).mode & 0o777, 0o600);
      });
      assert.equal(observed.pid, process.pid);
      assert.match(String(observed.token), /^[0-9a-f]{32}$/u);
    });
    await assert.rejects(access(path), { code: "ENOENT" });
  } finally {
    process.kill = originalKill;
    await rm(home, { recursive: true, force: true });
  }
});

test("stale T3 reclaim guard from a dead reclaimer is never stolen", macOnly, async (t) => {
  const { home, path } = await lockFixture();
  const guardPath = `${path}.reclaim`;
  const deadPid = 424242;
  await writePrivateFile(path, lockContents(deadPid, TOKEN_A));
  await writePrivateFile(guardPath, lockContents(deadPid, TOKEN_B));
  const originalKill = process.kill;
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid === deadPid) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    return originalKill(pid, signal);
  }) as typeof process.kill;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    await withHome(home, async () => {
      let entered = false;
      await assertLockedWithoutRunning(t, async () => {
        entered = true;
      });
      assert.equal(entered, false);
    });
    assert.equal(await readFile(path, "utf8"), lockContents(deadPid, TOKEN_A));
    assert.equal(await readFile(guardPath, "utf8"), lockContents(deadPid, TOKEN_B));
  } finally {
    t.mock.timers.reset();
    process.kill = originalKill;
    await rm(home, { recursive: true, force: true });
  }
});

test("live, empty, malformed or symlinked T3 reclaim guards are never stolen", macOnly, async (t) => {
  const { home, path } = await lockFixture();
  const guardPath = `${path}.reclaim`;
  const guardTarget = join(home, "guard-target.json");
  const deadPid = 424242;
  const originalKill = process.kill;
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid === deadPid) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    return originalKill(pid, signal);
  }) as typeof process.kill;
  try {
    await withHome(home, async () => {
      for (const kind of ["live", "empty", "malformed", "symlink"] as const) {
        await rm(path, { force: true });
        await rm(guardPath, { force: true });
        await writePrivateFile(path, lockContents(deadPid, TOKEN_A));
        if (kind === "live") await writePrivateFile(guardPath, lockContents(process.pid, TOKEN_B));
        else if (kind === "empty") await writePrivateFile(guardPath, "");
        else if (kind === "malformed") await writePrivateFile(guardPath, "not-json");
        else {
          await writePrivateFile(guardTarget, lockContents(deadPid, TOKEN_B));
          await symlink(guardTarget, guardPath);
        }
        t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
        let entered = false;
        try {
          await assertLockedWithoutRunning(t, async () => {
            entered = true;
          });
        } finally {
          t.mock.timers.reset();
        }
        assert.equal(entered, false, kind);
        assert.equal(await readFile(path, "utf8"), lockContents(deadPid, TOKEN_A), kind);
        if (kind === "symlink") assert.equal((await lstat(guardPath)).isSymbolicLink(), true);
        else
          assert.equal(
            await readFile(guardPath, "utf8"),
            kind === "live" ? lockContents(process.pid, TOKEN_B) : kind === "malformed" ? "not-json" : "",
            kind,
          );
      }
      await rm(guardTarget, { force: true });
    });
  } finally {
    process.kill = originalKill;
    await rm(home, { recursive: true, force: true });
  }
});

test("two claimants racing for a dead lock run one update at a time", macOnly, async () => {
  const { home, path } = await lockFixture();
  const deadPid = 424242;
  await writePrivateFile(path, lockContents(deadPid, TOKEN_A));
  const helper = new URL("../scripts/t3-config-lock.mjs", import.meta.url).href;
  const code = `import fsp,{writeFileSync} from 'node:fs';
import {access,readFile,rm,writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {homedir} from 'node:os';
const root=homedir(), id=process.argv[1], deadPid=Number(process.argv[2]);
const open=fsp.open;
fsp.open=async(...args)=>{try{return await open(...args)}catch(error){if(error.code==='EEXIST')await writeFile(root+'/contended.'+id,'');throw error}};
const originalKill=process.kill;
process.kill=(pid,signal)=>{
 if(pid===deadPid) throw Object.assign(new Error('ESRCH'),{code:'ESRCH'});
 if(pid!==process.pid) writeFileSync(root+'/checked.'+id,'');
 return originalKill(pid,signal);
};
syncBuiltinESMExports();
const {withT3ConfigLock}=await import(${JSON.stringify(helper)});
await writeFile(root+'/ready.'+id,'');
for(;;){try{await access(root+'/go');break}catch{await new Promise(r=>setTimeout(r,10))}}
await withT3ConfigLock(async()=>{
 await writeFile(root+'/entered.'+id,'');
 let ownsActive=false;
 try{await writeFile(root+'/active',id,{flag:'wx'});ownsActive=true}catch{await writeFile(root+'/overlap.'+id,'')}
 try{
  for(;;){try{await readFile(root+'/release');break}catch{await new Promise(r=>setTimeout(r,10))}}
  const path=root+'/state.json';
  let saved=[];try{saved=JSON.parse(await readFile(path,'utf8'))}catch{}
  await writeFile(path,JSON.stringify([...saved,id]));
 }finally{if(ownsActive)await rm(root+'/active',{force:true})}
});`;
  const children: ReturnType<typeof spawn>[] = [];
  const fixtures: Promise<void>[] = [];
  const launch = (id: string) => {
    let stderr = "";
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, id, String(deadPid)], {
      env: { ...process.env, HOME: home },
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    children.push(child);
    const fixture = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (exitCode) =>
        exitCode === 0 ? resolve() : reject(new Error(`Fixture process ${id} failed with exit ${exitCode}: ${stderr}`)),
      );
    });
    fixtures.push(fixture);
    return fixture;
  };
  const waitForAny = async (files: string[]) => {
    const deadline = Date.now() + 15000;
    for (;;) {
      for (const file of files) {
        try {
          await access(join(home, file));
          return file;
        } catch {}
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const waitFor = async (file: string) => (await waitForAny([file])) === file;
  try {
    const first = launch("first");
    const second = launch("second");
    assert.equal(await waitFor("ready.first"), true);
    assert.equal(await waitFor("ready.second"), true);
    await writeFile(join(home, "go"), "");
    const entered = await waitForAny(["entered.first", "entered.second"]);
    assert.notEqual(entered, null, "neither claimant entered the lock");
    const winner = entered === "entered.first" ? "first" : "second";
    const loser = winner === "first" ? "second" : "first";
    assert.equal(await waitFor(`checked.${loser}`), true, "second claimant never inspected the live owner lock");
    await assert.rejects(access(join(home, `entered.${loser}`)), { code: "ENOENT" });
    await assert.rejects(access(join(home, `overlap.${loser}`)), { code: "ENOENT" });
    await writeFile(join(home, "release"), "");
    await Promise.all([first, second]);
    assert.deepEqual(JSON.parse(await readFile(join(home, "state.json"), "utf8")), [winner, loser]);
    await assert.rejects(access(join(home, "overlap.first")), { code: "ENOENT" });
    await assert.rejects(access(path), { code: "ENOENT" });
  } finally {
    for (const child of children) child.kill();
    await Promise.allSettled(fixtures);
    await rm(home, { recursive: true, force: true });
  }
});

test("live T3 lock owner is never stolen", macOnly, async (t) => {
  const { home, path } = await lockFixture();
  const contents = lockContents(process.pid, TOKEN_A);
  await writePrivateFile(path, contents);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    await withHome(home, async () => {
      let entered = false;
      await assertLockedWithoutRunning(t, async () => {
        entered = true;
      });
      assert.equal(entered, false);
    });
    assert.equal(await readFile(path, "utf8"), contents);
  } finally {
    t.mock.timers.reset();
    await rm(home, { recursive: true, force: true });
  }
});

test("fresh and legacy empty T3 locks are never stolen", macOnly, async (t) => {
  const { home, path } = await lockFixture();
  try {
    await withHome(home, async () => {
      for (const legacy of [false, true]) {
        if (legacy) await utimes(path, new Date(0), new Date(0));
        else await writePrivateFile(path, "");
        t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
        let entered = false;
        try {
          await assertLockedWithoutRunning(t, async () => {
            entered = true;
          });
        } finally {
          t.mock.timers.reset();
        }
        assert.equal(entered, false);
        assert.equal(await readFile(path, "utf8"), "");
      }
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("symlinked T3 lock is never stolen", macOnly, async (t) => {
  const { home, path } = await lockFixture();
  const target = join(home, "outside.json");
  const contents = lockContents(424242, TOKEN_A);
  await writePrivateFile(target, contents);
  await symlink(target, path);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    await withHome(home, async () => {
      let entered = false;
      await assertLockedWithoutRunning(t, async () => {
        entered = true;
      });
      assert.equal(entered, false);
    });
    assert.equal((await lstat(path)).isSymbolicLink(), true);
    assert.equal(await readFile(target, "utf8"), contents);
  } finally {
    t.mock.timers.reset();
    await rm(home, { recursive: true, force: true });
  }
});

test("T3 lock with uncertain liveness is never stolen", macOnly, async (t) => {
  const { home, path } = await lockFixture();
  const uncertainPid = 525252;
  const contents = lockContents(uncertainPid, TOKEN_A);
  await writePrivateFile(path, contents);
  const originalKill = process.kill;
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid === uncertainPid) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    return originalKill(pid, signal);
  }) as typeof process.kill;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    await withHome(home, async () => {
      let entered = false;
      await assertLockedWithoutRunning(t, async () => {
        entered = true;
      });
      assert.equal(entered, false);
    });
    assert.equal(await readFile(path, "utf8"), contents);
  } finally {
    t.mock.timers.reset();
    process.kill = originalKill;
    await rm(home, { recursive: true, force: true });
  }
});

test("malformed or unprotected T3 locks are never stolen", macOnly, async (t) => {
  const { home, path } = await lockFixture();
  const deadPid = 424242;
  const originalKill = process.kill;
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid === deadPid) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    return originalKill(pid, signal);
  }) as typeof process.kill;
  try {
    await withHome(home, async () => {
      for (const contents of [lockContents(deadPid, TOKEN_A), "not-json"]) {
        await writePrivateFile(path, contents);
        if (contents.startsWith("{")) await chmod(path, 0o644);
        t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
        let entered = false;
        try {
          await assertLockedWithoutRunning(t, async () => {
            entered = true;
          });
        } finally {
          t.mock.timers.reset();
        }
        assert.equal(entered, false);
        assert.equal(await readFile(path, "utf8"), contents);
      }
    });
  } finally {
    process.kill = originalKill;
    await rm(home, { recursive: true, force: true });
  }
});

test("T3 config and lock readers reject FIFOs and oversized files without blocking", macOnly, async (t) => {
  const { home, root, path } = await lockFixture();
  try {
    const fifoConfig = join(root, "fifo-config.json");
    execFileSync("/usr/bin/mkfifo", [fifoConfig]);
    await assert.rejects(readT3Config(fifoConfig), /Unprotected configuration/u);
    const oversizedConfig = join(root, "oversized-config.json");
    await writePrivateFile(oversizedConfig, JSON.stringify({ payload: "x".repeat(17_000) }));
    await assert.rejects(readT3Config(oversizedConfig), /Unprotected configuration/u);

    execFileSync("/usr/bin/mkfifo", [path]);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    let entered = false;
    try {
      await withHome(home, async () => {
        await assertLockedWithoutRunning(t, async () => {
          entered = true;
        });
      });
    } finally {
      t.mock.timers.reset();
    }
    assert.equal(entered, false);
    assert.equal((await stat(path)).isFIFO(), true);
    await rm(path, { force: true });

    const oversizedLock = JSON.stringify({ padding: "x".repeat(1100) });
    await writePrivateFile(path, oversizedLock);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    entered = false;
    try {
      await withHome(home, async () => {
        await assertLockedWithoutRunning(t, async () => {
          entered = true;
        });
      });
    } finally {
      t.mock.timers.reset();
    }
    assert.equal(entered, false);
    assert.equal(await readFile(path, "utf8"), oversizedLock);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("late T3 lock cleanup cannot remove a replacement lock", macOnly, async () => {
  const { home, path } = await lockFixture();
  const replacement = lockContents(424242, TOKEN_B);
  try {
    await withHome(home, async () => {
      await withT3ConfigLock(async () => {
        const original = JSON.parse(await readFile(path, "utf8"));
        assert.equal(original.pid, process.pid);
        await rm(path);
        await writePrivateFile(path, replacement);
      });
      assert.equal(await readFile(path, "utf8"), replacement);
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("T3 lock is released after the launcher renames CodexDeck to AgentDeck", macOnly, async () => {
  const home = await mkdtemp(join(tmpdir(), "deck-t3-lock-"));
  const support = join(home, "Library", "Application Support");
  const legacy = join(support, "CodexDeck");
  const target = join(support, "AgentDeck");
  try {
    await mkdir(legacy, { recursive: true, mode: 0o700 });
    await withHome(home, async () => {
      await withT3ConfigLock(async () => {
        await rename(legacy, target);
        await access(join(target, "t3code-connect.lock"));
      });
      await assert.rejects(access(join(target, "t3code-connect.lock")), { code: "ENOENT" });
      await assert.rejects(access(legacy), { code: "ENOENT" });

      await rename(target, legacy);
      const replacement = lockContents(424242, TOKEN_B);
      await withT3ConfigLock(async () => {
        await rename(legacy, target);
        await rm(join(target, "t3code-connect.lock"));
        await writePrivateFile(join(target, "t3code-connect.lock"), replacement);
      });
      assert.equal(await readFile(join(target, "t3code-connect.lock"), "utf8"), replacement);
    });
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
