import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { acquirePidLock, isBridgeStateStale, removeStaleBridgeStateFile } from "../launcher/macos/agent-deck-macos.js";
import {
  createWatcherPolicyState,
  evaluateWatcherPolicy,
  resumeWatcherPolicyState,
} from "../launcher/macos/watcher-policy.js";

test("initial existing normal session remains untouched", () => {
  const result = evaluateWatcherPolicy(createWatcherPolicyState(0), {
    now: 0,
    generation: "A",
    bridgeHealthy: false,
  });
  assert.equal(result.action.type, "preserve-initial-session");
  assert.equal(result.state.suppressedInitialGeneration, "A");
});

test("same process generation is never recovery-restarted repeatedly", () => {
  let result = evaluateWatcherPolicy(createWatcherPolicyState(0), {
    now: 0,
    generation: "A",
    bridgeHealthy: true,
  });
  result = evaluateWatcherPolicy(result.state, { now: 30_000, generation: "B", bridgeHealthy: false });
  result = evaluateWatcherPolicy(result.state, { now: 40_000, generation: "B", bridgeHealthy: false });
  assert.equal(result.action.type, "restart-for-recovery");
  result = evaluateWatcherPolicy(result.state, { now: 640_000, generation: "B", bridgeHealthy: false });
  assert.deepEqual(result.action, { type: "wait", reason: "recovery-already-attempted-for-generation" });
});

test("rapid main-process replacement is detected without observing a stopped poll", () => {
  let result = evaluateWatcherPolicy(createWatcherPolicyState(0), {
    now: 0,
    generation: "A",
    bridgeHealthy: true,
  });
  result = evaluateWatcherPolicy(result.state, { now: 30_000, generation: "B", bridgeHealthy: false });
  assert.deepEqual(result.action, { type: "wait", reason: "confirm-stable-unbridged-generation" });
  result = evaluateWatcherPolicy(result.state, { now: 40_000, generation: "B", bridgeHealthy: false });
  assert.deepEqual(result.action, {
    type: "restart-for-recovery",
    generation: "B",
    reason: "previous-healthy-bridge-missing",
  });
});

test("an observed stopped interval never auto-launches Codex", () => {
  let result = evaluateWatcherPolicy(createWatcherPolicyState(0), {
    now: 0,
    generation: "A",
    bridgeHealthy: true,
  });
  result = evaluateWatcherPolicy(result.state, { now: 6_000, generation: null, bridgeHealthy: false });
  assert.deepEqual(result.action, { type: "wait", reason: "codex-not-running" });
  result = evaluateWatcherPolicy(result.state, { now: 8_001, generation: null, bridgeHealthy: false });
  assert.deepEqual(result.action, { type: "wait", reason: "codex-not-running" });
});

test("a recovery attempt opens a global circuit across replacement generations", () => {
  let result = evaluateWatcherPolicy(createWatcherPolicyState(0), {
    now: 0,
    generation: "A",
    bridgeHealthy: true,
  });
  result = evaluateWatcherPolicy(result.state, { now: 30_000, generation: "B", bridgeHealthy: false });
  result = evaluateWatcherPolicy(result.state, { now: 40_000, generation: "B", bridgeHealthy: false });
  assert.equal(result.action.type, "restart-for-recovery");
  result = evaluateWatcherPolicy(result.state, { now: 71_000, generation: "C", bridgeHealthy: false });
  assert.deepEqual(result.action, { type: "wait", reason: "automatic-recovery-circuit-open" });
});

test("LaunchAgent startup race waits, preserves a fresh install, and recovers prior bridge state", () => {
  let fresh = evaluateWatcherPolicy(createWatcherPolicyState(0), {
    now: 0,
    generation: null,
    bridgeHealthy: false,
  });
  fresh = evaluateWatcherPolicy(fresh.state, { now: 2_000, generation: "LOGIN", bridgeHealthy: false });
  assert.equal(fresh.action.type, "preserve-initial-session");

  let prior = evaluateWatcherPolicy(createWatcherPolicyState(0), {
    now: 0,
    generation: "OLD",
    bridgeHealthy: true,
  }).state;
  prior = resumeWatcherPolicyState(prior, 100_000);
  let resumed = evaluateWatcherPolicy(prior, { now: 101_000, generation: "LOGIN", bridgeHealthy: false });
  assert.deepEqual(resumed.action, { type: "wait", reason: "bridge-startup-pending" });
  resumed = evaluateWatcherPolicy(resumed.state, { now: 130_000, generation: "LOGIN", bridgeHealthy: false });
  assert.equal(resumed.action.type, "restart-for-recovery");
});

test("resumeWatcherPolicyState falls back to initial state for non-plain-object inputs", () => {
  const malformedInputs: unknown[] = [null, undefined, 123, "bad", true, [], ["gen-1"], new Date(0)];
  for (const input of malformedInputs) {
    const resumed = resumeWatcherPolicyState(input, 100_000);
    assert.deepEqual(resumed, {
      initialized: false,
      startupGraceUntil: 130_000,
      lastGeneration: null,
      suppressedInitialGeneration: null,
      stoppedSince: null,
      hadHealthyBridge: false,
      recoveryPendingUntil: 0,
      recoveryCooldownUntil: 0,
      unbridgedGeneration: null,
      unbridgedSince: null,
      recoveryAttempts: [],
    });
    const evaluated = evaluateWatcherPolicy(resumed, {
      now: 100_000,
      generation: "A",
      bridgeHealthy: false,
    });
    assert.deepEqual(evaluated.action, { type: "preserve-initial-session" });
    assert.equal(evaluated.state.initialized, true);
    assert.equal(evaluated.state.suppressedInitialGeneration, "A");
  }
});

test("resumeWatcherPolicyState normalizes malformed persisted fields without throwing or locking recovery", () => {
  const corrupted = resumeWatcherPolicyState(
    {
      initialized: "true",
      startupGraceUntil: Number.POSITIVE_INFINITY,
      lastGeneration: 123,
      suppressedInitialGeneration: "   ",
      stoppedSince: "yesterday",
      hadHealthyBridge: 1,
      recoveryPendingUntil: Number.NaN,
      recoveryCooldownUntil: Number.NEGATIVE_INFINITY,
      unbridgedGeneration: {},
      unbridgedSince: Number.POSITIVE_INFINITY,
      recoveryAttempts: 42,
      extra: "ignored",
    },
    100_000,
  );
  assert.deepEqual(corrupted, {
    initialized: false,
    startupGraceUntil: 130_000,
    lastGeneration: null,
    suppressedInitialGeneration: null,
    stoppedSince: null,
    hadHealthyBridge: false,
    recoveryPendingUntil: 130_000,
    recoveryCooldownUntil: 0,
    unbridgedGeneration: null,
    unbridgedSince: null,
    recoveryAttempts: [],
  });
  assert.equal("extra" in corrupted, false);

  const stringAttempts = resumeWatcherPolicyState({ recoveryAttempts: "bad" }, 100_000);
  assert.deepEqual(stringAttempts.recoveryAttempts, []);

  const negativeAndCoercible = resumeWatcherPolicyState(
    {
      lastGeneration: "",
      suppressedInitialGeneration: 99,
      recoveryPendingUntil: -50,
      recoveryCooldownUntil: "999999",
      recoveryAttempts: [
        "g01",
        42,
        null,
        undefined,
        "",
        "   ",
        Number.NaN,
        Number.POSITIVE_INFINITY,
        {},
        "g02",
        "g03",
        "g04",
        "g05",
        "g06",
        "g07",
        "g08",
        "g09",
        "g10",
        "g11",
        "g12",
        "g13",
        "g14",
        "g15",
        "g16",
        "g17",
        "g18",
      ],
    },
    100_000,
  );
  assert.equal(negativeAndCoercible.lastGeneration, null);
  assert.equal(negativeAndCoercible.suppressedInitialGeneration, null);
  assert.equal(negativeAndCoercible.recoveryPendingUntil, 130_000);
  assert.equal(negativeAndCoercible.recoveryCooldownUntil, 0);
  assert.deepEqual(negativeAndCoercible.recoveryAttempts, [
    "g03",
    "g04",
    "g05",
    "g06",
    "g07",
    "g08",
    "g09",
    "g10",
    "g11",
    "g12",
    "g13",
    "g14",
    "g15",
    "g16",
    "g17",
    "g18",
  ]);

  // JSON overflow numbers such as 1e309 parse to Infinity and must not permanently trip the circuit breaker.
  const overflowJson = JSON.parse(
    '{"initialized":true,"hadHealthyBridge":true,"recoveryPendingUntil":1e309,"recoveryCooldownUntil":1e309,"recoveryAttempts":42}',
  ) as unknown;
  const recovered = resumeWatcherPolicyState(overflowJson, 100_000);
  assert.equal(recovered.recoveryPendingUntil, 130_000);
  assert.equal(recovered.recoveryCooldownUntil, 0);
  assert.deepEqual(recovered.recoveryAttempts, []);

  let decision = evaluateWatcherPolicy(recovered, {
    now: 101_000,
    generation: "NEXT",
    bridgeHealthy: false,
  });
  assert.deepEqual(decision.action, { type: "wait", reason: "bridge-startup-pending" });
  decision = evaluateWatcherPolicy(decision.state, {
    now: 130_000,
    generation: "NEXT",
    bridgeHealthy: false,
  });
  assert.deepEqual(decision.action, {
    type: "restart-for-recovery",
    generation: "NEXT",
    reason: "previous-healthy-bridge-missing",
  });
});

test("resumeWatcherPolicyState preserves valid persisted state unchanged", () => {
  const stored = {
    initialized: true,
    startupGraceUntil: 30_000,
    lastGeneration: "123:Sat Aug 22 16:03:23 2026:/Applications/Codex.app/Contents/MacOS/Codex",
    suppressedInitialGeneration: "120:Sat Aug 22 15:00:00 2026:/Applications/Codex.app/Contents/MacOS/Codex",
    stoppedSince: 50_000,
    hadHealthyBridge: true,
    recoveryPendingUntil: 150_000,
    recoveryCooldownUntil: 640_000,
    unbridgedGeneration: "123:Sat Aug 22 16:03:23 2026:/Applications/Codex.app/Contents/MacOS/Codex",
    unbridgedSince: 45_000,
    recoveryAttempts: ["gen-1", "gen-2"],
  };
  const resumed = resumeWatcherPolicyState(stored, 100_000);
  assert.deepEqual(resumed, {
    initialized: true,
    startupGraceUntil: 130_000,
    lastGeneration: "123:Sat Aug 22 16:03:23 2026:/Applications/Codex.app/Contents/MacOS/Codex",
    suppressedInitialGeneration: "120:Sat Aug 22 15:00:00 2026:/Applications/Codex.app/Contents/MacOS/Codex",
    stoppedSince: null,
    hadHealthyBridge: true,
    recoveryPendingUntil: 150_000,
    recoveryCooldownUntil: 640_000,
    unbridgedGeneration: null,
    unbridgedSince: null,
    recoveryAttempts: ["gen-1", "gen-2"],
  });
  stored.recoveryAttempts.push("mutated-after-resume");
  assert.deepEqual(resumed.recoveryAttempts, ["gen-1", "gen-2"]);
});

test("stale port state is identified while the live port is retained", () => {
  assert.equal(isBridgeStateStale(56_871, 56_871), false);
  assert.equal(isBridgeStateStale(56_871, 56_872), true);
  assert.equal(isBridgeStateStale(70_000, null), true);
  assert.equal(isBridgeStateStale("not-a-port", null), true);
});

test("stale bridge-port file is removed but the active one is preserved", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-state-test-"));
  try {
    const path = join(root, "codex-micro-bridge.json");
    await writeFile(path, `${JSON.stringify({ port: 56_871 })}\n`);
    assert.equal(await removeStaleBridgeStateFile(path, 56_871), false);
    assert.match(await readFile(path, "utf8"), /56871/);
    assert.equal(await removeStaleBridgeStateFile(path, null), true);
    await assert.rejects(readFile(path, "utf8"), /ENOENT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("duplicate watcher instances exit safely under a PID lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-lock-test-"));
  try {
    const lockPath = join(root, "watcher.lock");
    const release = await acquirePidLock(lockPath);
    assert.ok(release);
    assert.equal(await acquirePidLock(lockPath), null);
    await release();
    const reacquired = await acquirePidLock(lockPath);
    assert.ok(reacquired);
    await reacquired();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function withFakeKill<T>(
  kill: (pid: number, signal?: string | number) => boolean,
  run: () => Promise<T>,
): Promise<T> {
  const original = process.kill;
  process.kill = ((pid: number, signal?: string | number) => kill(pid, signal)) as typeof process.kill;
  try {
    return await run();
  } finally {
    process.kill = original;
  }
}

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

test("incomplete watcher locks survive while fresh and are reclaimed once old without probing", async () => {
  const cases: Array<[string, string | null]> = [
    ["missing", null],
    ["empty", ""],
    ["whitespace", " \n"],
    ["zero", "0\n"],
    ["negative", "-1\n"],
    ["decimal", "12.5\n"],
  ];
  for (const [name, content] of cases) {
    const root = await mkdtemp(join(tmpdir(), `codex-deck-lock-${name}-`));
    try {
      const lockPath = join(root, "watcher.lock");
      await mkdir(lockPath, { mode: 0o700 });
      if (content !== null) await writeFile(join(lockPath, "pid"), content);
      const calls: number[] = [];
      await withFakeKill(
        (pid) => {
          calls.push(pid);
          return true;
        },
        async () => {
          assert.equal(await acquirePidLock(lockPath), null, `${name} fresh lock must survive`);
          if (content === null) await assert.rejects(readFile(join(lockPath, "pid"), "utf8"), /ENOENT/);
          else assert.equal(await readFile(join(lockPath, "pid"), "utf8"), content);
        },
      );
      assert.equal(calls.length, 0, `${name} invalid owner must not be probed`);
      const old = new Date(Date.now() - 60_000);
      await utimes(lockPath, old, old);
      await withFakeKill(
        (pid) => {
          calls.push(pid);
          return true;
        },
        async () => {
          const release = await acquirePidLock(lockPath);
          assert.ok(release, `${name} old incomplete lock must be reclaimed`);
          assert.equal(await readFile(join(lockPath, "pid"), "utf8"), `${process.pid}\n`);
          await release();
        },
      );
      assert.equal(calls.length, 0, `${name} old incomplete lock must not be probed`);
      await assert.rejects(stat(lockPath), /ENOENT/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("recorded watcher owners are reclaimed only when probing reports ESRCH", async () => {
  const scenarios: Array<{ name: string; probe: () => boolean; reclaims: boolean }> = [
    {
      name: "dead",
      probe: () => {
        throw errno("ESRCH");
      },
      reclaims: true,
    },
    { name: "live", probe: () => true, reclaims: false },
    {
      name: "EPERM",
      probe: () => {
        throw errno("EPERM");
      },
      reclaims: false,
    },
  ];
  for (const scenario of scenarios) {
    const root = await mkdtemp(join(tmpdir(), `codex-deck-lock-owner-${scenario.name}-`));
    try {
      const lockPath = join(root, "watcher.lock");
      await mkdir(lockPath, { mode: 0o700 });
      await writeFile(join(lockPath, "pid"), "424242\n");
      const old = new Date(Date.now() - 60_000);
      await utimes(lockPath, old, old);
      const calls: Array<[number, string | number | undefined]> = [];
      await withFakeKill(
        (pid, signal) => {
          calls.push([pid, signal]);
          return scenario.probe();
        },
        async () => {
          const release = await acquirePidLock(lockPath);
          assert.deepEqual(calls, [[424242, 0]], `${scenario.name} must probe the recorded owner once`);
          if (scenario.reclaims) {
            assert.ok(release, "ESRCH must reclaim the stale owner");
            assert.equal(await readFile(join(lockPath, "pid"), "utf8"), `${process.pid}\n`);
            await release();
          } else {
            assert.equal(release, null, `${scenario.name} must preserve the existing owner`);
            assert.equal(await readFile(join(lockPath, "pid"), "utf8"), "424242\n");
            await assert.rejects(readFile(join(lockPath, "owner"), "utf8"), /ENOENT/);
          }
        },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("a live PID that started after the lock was created is a reused PID and loses the lock", {
  skip: process.platform === "win32" ? "process start times come from the POSIX ps command" : false,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-lock-reused-"));
  try {
    const lockPath = join(root, "watcher.lock");
    await mkdir(lockPath, { mode: 0o700 });
    await writeFile(join(lockPath, "pid"), `${process.pid}\n`);
    assert.equal(await acquirePidLock(lockPath), null, "an owner older than its lock keeps it");
    await assert.rejects(readFile(join(lockPath, "owner"), "utf8"), /ENOENT/);

    const old = new Date(performance.timeOrigin - 60_000);
    await utimes(lockPath, old, old);
    const release = await acquirePidLock(lockPath);
    assert.ok(release, "a lock older than the process holding its PID is stale");
    assert.equal(await acquirePidLock(lockPath), null, "the reclaimed lock is live again");
    await release();
    await assert.rejects(stat(lockPath), /ENOENT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("two competing watcher acquisitions yield one owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-lock-race-"));
  try {
    const lockPath = join(root, "watcher.lock");
    const firstRound = await Promise.all([acquirePidLock(lockPath), acquirePidLock(lockPath)]);
    assert.equal(firstRound.filter(Boolean).length, 1, "one fresh acquisition wins");
    const firstRelease = firstRound.find((release) => release !== null);
    assert.ok(firstRelease);
    assert.equal(await readFile(join(lockPath, "pid"), "utf8"), `${process.pid}\n`);
    await firstRelease();

    await mkdir(lockPath, { mode: 0o700 });
    await writeFile(join(lockPath, "pid"), "424242\n");
    const old = new Date(Date.now() - 60_000);
    await utimes(lockPath, old, old);
    await withFakeKill(
      () => {
        throw errno("ESRCH");
      },
      async () => {
        const secondRound = await Promise.all([acquirePidLock(lockPath), acquirePidLock(lockPath)]);
        assert.equal(secondRound.filter(Boolean).length, 1, "one stale-lock reclamation wins");
        const release = secondRound.find((value) => value !== null);
        assert.ok(release);
        assert.equal(await readFile(join(lockPath, "pid"), "utf8"), `${process.pid}\n`);
        await release();
      },
    );

    // Interleaved stale reclaim: B reads a dead pid and pauses while A reclaims and becomes owner;
    // when B resumes, its dev/ino check must restore A's fresh lock and return null.
    await mkdir(lockPath, { mode: 0o700 });
    await writeFile(join(lockPath, "pid"), "424242\n");
    await utimes(lockPath, old, old);
    await withFakeKill(
      () => {
        throw errno("ESRCH");
      },
      async () => {
        const originalReadFile = fsp.readFile;
        let heldFirstPid = false;
        let releaseFirst!: () => void;
        const firstPaused = new Promise<void>((resolve) => {
          fsp.readFile = (async (...args: Parameters<typeof originalReadFile>) => {
            const result = await originalReadFile(...args);
            if (!heldFirstPid && basename(String(args[0])) === "pid") {
              heldFirstPid = true;
              resolve();
              await new Promise<void>((resume) => {
                releaseFirst = resume;
              });
            }
            return result;
          }) as typeof originalReadFile;
          syncBuiltinESMExports();
        });
        try {
          const contenderB = acquirePidLock(lockPath);
          await firstPaused;
          const releaseA = await acquirePidLock(lockPath);
          assert.ok(releaseA, "A must acquire the stale lock while B is paused");
          const ownerA = await originalReadFile(join(lockPath, "owner"), "utf8");
          releaseFirst();
          const releaseB = await contenderB;
          assert.equal(releaseB, null, "B must not steal A's fresh lock after A reclaimed it");
          assert.equal(
            await originalReadFile(join(lockPath, "owner"), "utf8"),
            ownerA,
            "A's lock owner token must remain intact",
          );
          await releaseA();
        } finally {
          fsp.readFile = originalReadFile;
          syncBuiltinESMExports();
        }
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a late watcher lock release cannot remove a replacement lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-lock-release-"));
  try {
    const lockPath = join(root, "watcher.lock");
    const release = await acquirePidLock(lockPath);
    assert.ok(release);
    await writeFile(join(lockPath, "pid"), "777777\n");
    await release();
    assert.equal(await readFile(join(lockPath, "pid"), "utf8"), "777777\n");

    await rm(lockPath, { recursive: true, force: true });
    await mkdir(lockPath, { mode: 0o700 });
    await writeFile(join(lockPath, "owner"), "replacement-owner\n");
    await writeFile(join(lockPath, "pid"), `${process.pid}\n`);
    await release();
    assert.equal(await readFile(join(lockPath, "pid"), "utf8"), `${process.pid}\n`);
    assert.equal(await readFile(join(lockPath, "owner"), "utf8"), "replacement-owner\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("failed watcher lock initialization cleans up its incomplete lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-lock-init-"));
  const originalWriteFile = fsp.writeFile;
  fsp.writeFile = (async (path: Parameters<typeof fsp.writeFile>[0], ...args: unknown[]) => {
    if (basename(String(path)) === "pid") throw errno("EIO");
    return (originalWriteFile as (...parameters: unknown[]) => Promise<void>)(path, ...args);
  }) as typeof fsp.writeFile;
  syncBuiltinESMExports();
  try {
    const lockPath = join(root, "watcher.lock");
    await assert.rejects(acquirePidLock(lockPath), /EIO/);
    await assert.rejects(stat(lockPath), /ENOENT/);
  } finally {
    fsp.writeFile = originalWriteFile;
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});
