import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { Stats } from "node:fs";
import fs, { appendFile, chmod, mkdtemp, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { UsageSnapshot } from "#agents";
import { readCodexBarUsage, selectUsageWindow } from "#usage";

const NOW = Date.parse("2026-09-17T20:00:00Z");
const POSIX_ONLY = { skip: process.platform === "win32" };

function snapshotText(updatedAt: number, remainingPercent: number, note = ""): string {
  return JSON.stringify({
    entries: [
      {
        provider: "codex",
        updatedAt,
        note,
        usageRows: [
          {
            id: "session",
            percentLeft: remainingPercent,
            window: { windowMinutes: 300 },
          },
        ],
      },
    ],
  });
}

async function withDirectory(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "codex-bar-usage-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Publishes `value` as a CodexBar snapshot file and reads it back at `NOW`. */
async function readSnapshot(value: unknown): Promise<UsageSnapshot | undefined> {
  let usage: UsageSnapshot | undefined;
  await withDirectory(async (root) => {
    const path = join(root, "widget-snapshot.json");
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
    usage = await readCodexBarUsage([path], NOW);
  });
  return usage;
}

test("projects only bounded Codex quota windows", POSIX_ONLY, async () => {
  const usage = await readSnapshot({
    generatedAt: "2026-09-17T20:00:00Z",
    entries: [
      {
        provider: "codex",
        updatedAt: "2026-09-17T19:59:00Z",
        creditsRemaining: 123,
        tokenUsage: { sessionTokens: 999 },
        dailyUsage: [{ costUSD: 99 }],
        usageRows: [
          {
            id: "session",
            title: "5 hours",
            percentLeft: 75,
            window: {
              usedPercent: 99,
              windowMinutes: 300,
              resetsAt: "2026-09-17T22:00:00Z",
              resetDescription: "private copy",
            },
          },
          {
            id: "weekly",
            title: "Weekly",
            percentLeft: 40,
            window: {
              usedPercent: 60,
              windowMinutes: 10080,
              resetsAt: "2026-09-21T20:00:00Z",
            },
          },
        ],
      },
    ],
  });

  assert.deepEqual(usage, {
    observedAt: Date.parse("2026-09-17T19:59:00Z"),
    resetCreditsAvailable: null,
    resetCreditsApplicable: null,
    windows: [
      {
        id: "session",
        kind: "five-hour",
        usedPercent: 25,
        remainingPercent: 75,
        windowDurationMins: 300,
        resetsAt: Date.parse("2026-09-17T22:00:00Z"),
      },
      {
        id: "weekly",
        kind: "weekly",
        usedPercent: 60,
        remainingPercent: 40,
        windowDurationMins: 10080,
        resetsAt: Date.parse("2026-09-21T20:00:00Z"),
      },
    ],
  });
  assert.doesNotMatch(JSON.stringify(usage), /private copy|sessionTokens|costUSD|creditsRemaining/u);
});

test("keeps recognized windows when more than eight distinct rows exist", POSIX_ONLY, async () => {
  const extraRows = Array.from({ length: 8 }, (_, index) => ({
    id: `extra-${index}`,
    percentLeft: 50,
    window: { windowMinutes: 60 + index },
  }));
  const usage = await readSnapshot({
    entries: [
      {
        provider: "codex",
        updatedAt: NOW,
        usageRows: [
          ...extraRows,
          { id: "five", percentLeft: 75, window: { windowMinutes: 300 } },
          { id: "weekly", percentLeft: 40, window: { windowMinutes: 10_080 } },
        ],
      },
    ],
  });
  assert.ok(usage);
  assert.equal(usage.windows.length, 8);
  assert.deepEqual(
    usage.windows.map((window) => window.id),
    ["extra-0", "extra-1", "extra-2", "extra-3", "extra-4", "extra-5", "five", "weekly"],
  );
  assert.equal(selectUsageWindow(usage, "five-hour")?.id, "five");
  assert.equal(selectUsageWindow(usage, "weekly")?.id, "weekly");
});

test("uses primary and secondary when rows are absent", POSIX_ONLY, async () => {
  const usage = await readSnapshot({
    entries: [
      {
        provider: { id: "codex" },
        updatedAt: NOW,
        primary: { usedPercent: 10, windowMinutes: 300 },
        secondary: { usedPercent: 20, windowMinutes: 10080 },
      },
    ],
  });
  assert.deepEqual(
    usage?.windows.map((window) => window.kind),
    ["five-hour", "weekly"],
  );
});

test("rejects stale, future, malformed, and non-Codex entries", POSIX_ONLY, async () => {
  const entry = (provider: string, updatedAt: number) => ({
    entries: [{ provider, updatedAt, usageRows: [{ percentLeft: 50 }] }],
  });
  assert.equal((await readSnapshot(entry("codex", NOW)))?.windows[0]?.remainingPercent, 50);
  assert.equal(await readSnapshot(entry("codex", NOW - 300_001)), undefined);
  assert.equal(await readSnapshot(entry("codex", NOW + 60_001)), undefined);
  assert.equal(await readSnapshot(entry("claude", NOW)), undefined);
  assert.equal(await readSnapshot({ entries: "wrong" }), undefined);
});

test("rechecks freshness against the current time for reused snapshots", POSIX_ONLY, async () => {
  await withDirectory(async (root) => {
    const path = join(root, "widget-snapshot.json");
    await writeFile(path, snapshotText(NOW, 75), { mode: 0o600 });
    assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 75);
    assert.equal((await readCodexBarUsage([path], NOW + 300_000))?.windows[0]?.remainingPercent, 75);
    assert.equal(await readCodexBarUsage([path], NOW + 300_001), undefined);
    assert.equal((await readCodexBarUsage([path], NOW + 1_000))?.windows[0]?.remainingPercent, 75);
  });
});

test("picks up in-place rewrites and atomic replacements", POSIX_ONLY, async () => {
  await withDirectory(async (root) => {
    const path = join(root, "widget-snapshot.json");
    const replacement = join(root, "replacement.json");
    await writeFile(path, snapshotText(NOW, 75), { mode: 0o600 });
    assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 75);

    await writeFile(path, snapshotText(NOW, 40, "updated"), { mode: 0o600 });
    assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 40);

    await writeFile(replacement, snapshotText(NOW, 55, "updated"), { mode: 0o600 });
    await rename(replacement, path);
    assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 55);
  });
});

test("recomputes the newest candidate when a cached file updates", POSIX_ONLY, async () => {
  await withDirectory(async (root) => {
    const older = join(root, "older.json");
    const newer = join(root, "newer.json");
    await writeFile(older, snapshotText(NOW - 30_000, 90), { mode: 0o600 });
    await writeFile(newer, snapshotText(NOW - 20_000, 80), { mode: 0o600 });
    assert.equal((await readCodexBarUsage([older, newer], NOW))?.windows[0]?.remainingPercent, 80);

    await writeFile(older, snapshotText(NOW - 1_000, 70, "fresher"), { mode: 0o600 });
    assert.equal((await readCodexBarUsage([older, newer], NOW))?.windows[0]?.remainingPercent, 70);
  });
});

test("does not cache invalid JSON or insecure files as success", POSIX_ONLY, async () => {
  await withDirectory(async (root) => {
    const path = join(root, "widget-snapshot.json");
    await writeFile(path, "{not json", { mode: 0o600 });
    assert.equal(await readCodexBarUsage([path], NOW), undefined);

    await writeFile(path, snapshotText(NOW, 50), { mode: 0o600 });
    assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 50);

    await chmod(path, 0o666);
    assert.equal(await readCodexBarUsage([path], NOW), undefined);
    await chmod(path, 0o600);
    assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 50);
  });
});

test("rejects symlink swaps immediately and recovers after a regular file returns", POSIX_ONLY, async () => {
  await withDirectory(async (root) => {
    const path = join(root, "widget-snapshot.json");
    const target = join(root, "target.json");
    await writeFile(path, snapshotText(NOW, 60), { mode: 0o600 });
    await writeFile(target, snapshotText(NOW, 30), { mode: 0o600 });
    assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 60);

    await unlink(path);
    await symlink(target, path);
    assert.equal(await readCodexBarUsage([path], NOW), undefined);

    await unlink(path);
    await writeFile(path, snapshotText(NOW, 20), { mode: 0o600 });
    assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 20);
  });
});

test("rejects snapshots above the size limit", POSIX_ONLY, async () => {
  await withDirectory(async (root) => {
    const path = join(root, "widget-snapshot.json");
    await writeFile(path, "x".repeat(1024 * 1024 + 1), { mode: 0o600 });
    assert.equal(await readCodexBarUsage([path], NOW), undefined);
  });
});

for (const fault of ["growth", "short read", "same-size ctime change"] as const) {
  test(
    `skips an inconsistent ${fault} without caching and retries after a stable read`,
    POSIX_ONLY,
    async (context) => {
      await withDirectory(async (root) => {
        const unstable = join(root, "unstable.json");
        const stable = join(root, "stable.json");
        await writeFile(unstable, snapshotText(NOW - 10_000, 90), { mode: 0o600 });
        await writeFile(stable, snapshotText(NOW - 20_000, 80), { mode: 0o600 });
        const originalOpen = fs.open;
        let injectFault = true;
        const mockedOpen = context.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
          const handle = await originalOpen(...args);
          if (!injectFault || args[0] !== unstable) return handle;
          injectFault = false;
          const originalRead = handle.read.bind(handle);
          if (fault === "growth") {
            context.mock.method(handle, "read", async (...values: Parameters<typeof handle.read>) => {
              const result = await originalRead(...values);
              await appendFile(unstable, " ");
              return result;
            });
          } else {
            let first = true;
            context.mock.method(
              handle,
              "read",
              async (buffer: Buffer, offset: number, length: number, position: number | null) => {
                if (first) {
                  first = false;
                  if (fault === "short read") return originalRead(buffer, offset, Math.floor(length / 2), position);
                  await writeFile(unstable, snapshotText(NOW - 10_000, 85), { mode: 0o600 });
                }
                return originalRead(buffer, offset, length, position);
              },
            );
          }
          return handle;
        });
        syncBuiltinESMExports();
        try {
          assert.equal((await readCodexBarUsage([unstable, stable], NOW))?.windows[0]?.remainingPercent, 80);
          assert.equal(
            (await readCodexBarUsage([unstable, stable], NOW))?.windows[0]?.remainingPercent,
            fault === "same-size ctime change" ? 85 : 90,
          );
        } finally {
          mockedOpen.mock.restore();
          syncBuiltinESMExports();
        }
      });
    },
  );
}

test("reuses the projection for unchanged files and still expires stale entries", POSIX_ONLY, async (context) => {
  await withDirectory(async (root) => {
    const path = join(root, "widget-snapshot.json");
    await writeFile(path, snapshotText(NOW, 75), { mode: 0o600 });
    const originalOpen = fs.open;
    let reads = 0;
    const mockedOpen = context.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      const originalRead = handle.read.bind(handle);
      context.mock.method(handle, "read", async (...values: Parameters<typeof handle.read>) => {
        reads += 1;
        return originalRead(...values);
      });
      return handle;
    });
    syncBuiltinESMExports();
    try {
      assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 75);
      assert.equal(reads, 1);
      assert.equal((await readCodexBarUsage([path], NOW + 1_000))?.windows[0]?.remainingPercent, 75);
      assert.equal(reads, 1);
      assert.equal(await readCodexBarUsage([path], NOW + 300_001), undefined);
      assert.equal(reads, 1);
    } finally {
      mockedOpen.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("returns independent copies of reused windows", POSIX_ONLY, async () => {
  await withDirectory(async (root) => {
    const path = join(root, "widget-snapshot.json");
    await writeFile(path, snapshotText(NOW, 75), { mode: 0o600 });
    const first = await readCodexBarUsage([path], NOW);
    assert.ok(first);
    first.windows[0]!.remainingPercent = 1;
    assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 75);
  });
});

test("skips a FIFO candidate without blocking and falls through to the next valid snapshot", {
  skip: process.platform === "win32" ? "POSIX FIFO test" : false,
  timeout: 5_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-bar-usage-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const fifoPath = join(root, "fifo-snapshot.json");
  const validPath = join(root, "valid-snapshot.json");
  execFileSync("/usr/bin/mkfifo", [fifoPath]);
  await writeFile(validPath, snapshotText(NOW, 68), { mode: 0o600 });

  const usage = await readCodexBarUsage([fifoPath, validPath], NOW);
  assert.deepEqual(usage, {
    observedAt: NOW,
    resetCreditsAvailable: null,
    resetCreditsApplicable: null,
    windows: [
      {
        id: "session",
        kind: "five-hour",
        usedPercent: 32,
        remainingPercent: 68,
        windowDurationMins: 300,
        resetsAt: null,
      },
    ],
  });
});

for (const failure of ["missing", "symlink", "invalid json", "oversized", "fifo"] as const) {
  test(`evicts cached snapshot after ${failure} error and reloads a recreated file even with identical stats`, {
    skip: process.platform === "win32" ? "POSIX cache eviction test" : false,
    timeout: 5_000,
  }, async (context) => {
    const root = await mkdtemp(join(tmpdir(), "codex-bar-usage-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "widget-snapshot.json");
    const target = join(root, "target.json");
    await writeFile(path, snapshotText(NOW, 75), { mode: 0o600 });
    await writeFile(target, snapshotText(NOW, 30), { mode: 0o600 });
    const initialStats = await stat(path);

    const originalOpen = fs.open;
    let reads = 0;
    let spoofSignature: Stats | undefined;
    const mockedOpen = context.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (args[0] !== path) return handle;
      const originalRead = handle.read.bind(handle);
      context.mock.method(handle, "read", async (...values: Parameters<typeof handle.read>) => {
        reads += 1;
        return originalRead(...values);
      });
      if (spoofSignature) {
        const fakeStats = spoofSignature;
        context.mock.method(handle, "stat", async () => fakeStats);
      }
      return handle;
    });
    syncBuiltinESMExports();
    context.after(() => {
      mockedOpen.mock.restore();
      syncBuiltinESMExports();
    });

    assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 75);
    assert.equal(reads, 1);

    if (failure === "missing") {
      await unlink(path);
    } else if (failure === "symlink") {
      await unlink(path);
      await symlink(target, path);
    } else if (failure === "invalid json") {
      await writeFile(path, "{not json", { mode: 0o600 });
    } else if (failure === "oversized") {
      await writeFile(path, "x".repeat(1024 * 1024 + 1), { mode: 0o600 });
    } else {
      await unlink(path);
      execFileSync("/usr/bin/mkfifo", [path]);
    }

    assert.equal(await readCodexBarUsage([path], NOW), undefined);

    if (failure === "symlink" || failure === "fifo") await unlink(path);
    await writeFile(path, snapshotText(NOW, 42), { mode: 0o600 });
    spoofSignature = initialStats;
    const readsBeforeReload = reads;

    const reloaded = await readCodexBarUsage([path], NOW);
    assert.equal(reloaded?.windows[0]?.remainingPercent, 42);
    assert.equal(reads, readsBeforeReload + 1);
  });
}
