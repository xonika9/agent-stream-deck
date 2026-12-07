import assert from "node:assert/strict";
import { chmod, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CODEX_BAR_FRESH_MS, parseCodexBarUsage, readCodexBarUsage } from "#usage";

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

test("projects only bounded Codex quota windows", () => {
  const usage = parseCodexBarUsage(
    {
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
    },
    NOW,
  );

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

test("uses primary and secondary when rows are absent", () => {
  const usage = parseCodexBarUsage(
    {
      entries: [
        {
          provider: { id: "codex" },
          updatedAt: NOW,
          primary: { usedPercent: 10, windowMinutes: 300 },
          secondary: { usedPercent: 20, windowMinutes: 10080 },
        },
      ],
    },
    NOW,
  );
  assert.deepEqual(
    usage?.windows.map((window) => window.kind),
    ["five-hour", "weekly"],
  );
});

test("rejects stale, future, malformed, and non-Codex entries", () => {
  assert.equal(
    parseCodexBarUsage(
      { entries: [{ provider: "codex", updatedAt: NOW - CODEX_BAR_FRESH_MS - 1, usageRows: [{ percentLeft: 50 }] }] },
      NOW,
    ),
    undefined,
  );
  assert.equal(
    parseCodexBarUsage(
      { entries: [{ provider: "codex", updatedAt: NOW + 60_001, usageRows: [{ percentLeft: 50 }] }] },
      NOW,
    ),
    undefined,
  );
  assert.equal(
    parseCodexBarUsage({ entries: [{ provider: "claude", updatedAt: NOW, usageRows: [{ percentLeft: 50 }] }] }, NOW),
    undefined,
  );
  assert.equal(parseCodexBarUsage({ entries: "wrong" }, NOW), undefined);
});

test("rechecks freshness against the current time for reused snapshots", POSIX_ONLY, async () => {
  await withDirectory(async (root) => {
    const path = join(root, "widget-snapshot.json");
    await writeFile(path, snapshotText(NOW, 75), { mode: 0o600 });
    assert.equal((await readCodexBarUsage([path], NOW))?.windows[0]?.remainingPercent, 75);
    assert.equal((await readCodexBarUsage([path], NOW + CODEX_BAR_FRESH_MS))?.windows[0]?.remainingPercent, 75);
    assert.equal(await readCodexBarUsage([path], NOW + CODEX_BAR_FRESH_MS + 1), undefined);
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
