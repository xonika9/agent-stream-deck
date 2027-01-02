import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { appendFile, mkdir, mkdtemp, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexSessionOwnershipIndex, sessionIdFromRolloutFilename, sessionIdFromThreadKey } from "#codex";
import type { MicroSnapshot } from "#agents";

const owned = "019f7336-04a2-72f1-af41-2f216ccdc3d0";
const mirrored = "019f6de7-44c2-7fe2-9d17-9322c952e626";

test("session ownership is derived from exact rollout filenames, not message references", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-ownership-"));
  try {
    const dated = join(root, "2026", "07", "18");
    await mkdir(dated, { recursive: true });
    await writeFile(join(dated, `rollout-2026-07-18T00-00-00-${owned}.jsonl`), "{}\n");
    await writeFile(join(dated, "rollout-containing-another-thread-reference.jsonl"), mirrored);
    const index = new CodexSessionOwnershipIndex([root], 60_000);
    const annotated = await index.annotate(snapshot());
    assert.equal(annotated.slots[0]!.ownedByHost, true);
    assert.equal(annotated.slots[1]!.ownedByHost, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rollout and prefixed thread identities use the same UUID", () => {
  assert.equal(sessionIdFromRolloutFilename(`rollout-time-${owned}.jsonl`), owned);
  assert.equal(sessionIdFromThreadKey(`local:${owned}`), owned);
  assert.equal(sessionIdFromThreadKey("local:../../secret"), null);
});

test("recent local rollout tails expose structural working and completion state without task contents", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-presence-"));
  try {
    const activeId = "10000000-0000-4000-8000-000000000001";
    const completeId = "10000000-0000-4000-8000-000000000002";
    await writeFile(
      join(root, `rollout-now-${activeId}.jsonl`),
      '{"type":"event_msg","payload":{"type":"agent_reasoning"}}\n',
    );
    await writeFile(
      join(root, `rollout-now-${completeId}.jsonl`),
      '{"type":"event_msg","payload":{"type":"agent_reasoning"}}\n{"type":"event_msg","payload":{"type":"task_complete"}}\n',
    );
    const annotated = await new CodexSessionOwnershipIndex([root], 60_000).annotate(snapshot());
    const states = new Map(annotated.hostSessions?.map((session) => [session.threadId, session.status]));
    assert.equal(states.get(activeId), "working");
    assert.equal(states.get(completeId), "complete");
    const index = new CodexSessionOwnershipIndex([root], 60_000);
    const beforeOpen = await index.annotate(snapshot());
    assert.equal(beforeOpen.hostSessions?.find((session) => session.threadId === completeId)?.status, "complete");
    index.markOpened(`local:${completeId}`);
    const afterOpen = await index.annotate(snapshot());
    assert.equal(afterOpen.hostSessions?.find((session) => session.threadId === completeId)?.status, "idle");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("current response_item records keep a long-running Codex task working after task_started leaves the tail", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-current-presence-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000009";
    const path = join(root, `rollout-now-${threadId}.jsonl`);
    await writeFile(
      path,
      '{"type":"event_msg","payload":{"type":"task_started"}}\n' +
        `${"x".repeat(520 * 1024)}\n` +
        '{"timestamp":"2026-07-21T20:00:00.000Z","type":"response_item","payload":{"type":"reasoning"}}\n' +
        '{"timestamp":"2026-07-21T20:00:01.000Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec"}}\n',
    );
    const now = Date.parse("2026-07-21T20:00:02.000Z");
    const annotated = await new CodexSessionOwnershipIndex([root], 0).annotate(snapshotFor(threadId, false), now);
    const session = annotated.hostSessions?.find((candidate) => candidate.threadId === threadId);
    assert.equal(session?.status, "working");
    assert.equal(session?.activityAt, Date.parse("2026-07-21T20:00:01.000Z"));
    assert.equal(annotated.slots[0]!.status, "working");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only structural user_message records advance the content-free work-start pair", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-work-start-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000011";
    const path = join(root, `rollout-now-${threadId}.jsonl`);
    const first =
      '{"timestamp":"2026-07-21T20:00:00.000Z","type":"event_msg","payload":{"type":"user_message","message":"private"}}\n';
    await writeFile(
      path,
      first +
        '{"timestamp":"2026-07-21T20:00:01.000Z","type":"event_msg","payload":{"type":"task_started"}}\n' +
        '{"timestamp":"2026-07-21T20:00:02.000Z","type":"event_msg","payload":{"type":"agent_reasoning"}}\n' +
        '{"timestamp":"2026-07-21T20:00:03.000Z","type":"event_msg","payload":{"type":"thread_name_updated"}}\n' +
        '{"timestamp":"2026-07-21T20:00:04.000Z","type":"response_item","payload":{"type":"message","role":"assistant"}}\n',
    );
    const index = new CodexSessionOwnershipIndex([root], 0);
    let annotated = await index.annotate(snapshotFor(threadId, true), Date.parse("2026-07-21T20:00:05.000Z"));
    let session = annotated.hostSessions?.find((candidate) => candidate.threadId === threadId);
    assert.equal(session?.workStartedAt, Date.parse("2026-07-21T20:00:00.000Z"));
    assert.equal(session?.workStartRevision, 0);
    assert.equal(annotated.slots[0]!.workStartedAt, session?.workStartedAt);
    assert.equal(annotated.slots[0]!.workStartRevision, session?.workStartRevision);

    const second =
      '{"timestamp":"2026-07-21T20:01:00.000Z","type":"event_msg","payload":{"type":"user_message","message":"more private"}}\n';
    await appendFile(path, second);
    annotated = await index.annotate(snapshotFor(threadId, false), Date.parse("2026-07-21T20:01:01.000Z"));
    session = annotated.hostSessions?.find((candidate) => candidate.threadId === threadId);
    assert.equal(session?.workStartedAt, Date.parse("2026-07-21T20:01:00.000Z"));
    assert.equal(
      session?.workStartRevision,
      Buffer.byteLength(
        first +
          '{"timestamp":"2026-07-21T20:00:01.000Z","type":"event_msg","payload":{"type":"task_started"}}\n' +
          '{"timestamp":"2026-07-21T20:00:02.000Z","type":"event_msg","payload":{"type":"agent_reasoning"}}\n' +
          '{"timestamp":"2026-07-21T20:00:03.000Z","type":"event_msg","payload":{"type":"thread_name_updated"}}\n' +
          '{"timestamp":"2026-07-21T20:00:04.000Z","type":"response_item","payload":{"type":"message","role":"assistant"}}\n',
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("work-start retention survives tail rollover only in the observing process", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-work-start-tail-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000012";
    const path = join(root, `rollout-now-${threadId}.jsonl`);
    const startedAt = Date.parse("2026-07-21T20:00:00.000Z");
    await writeFile(
      path,
      '{"timestamp":"2026-07-21T20:00:00.000Z","type":"event_msg","payload":{"type":"user_message","message":"private"}}\n' +
        '{"timestamp":"2026-07-21T20:00:01.000Z","type":"event_msg","payload":{"type":"task_started"}}\n',
    );
    const index = new CodexSessionOwnershipIndex([root], 0);
    let annotated = await index.annotate(snapshotFor(threadId, false), startedAt + 2_000);
    assert.equal(annotated.hostSessions?.find((session) => session.threadId === threadId)?.workStartedAt, startedAt);

    await appendFile(
      path,
      `${"x".repeat(520 * 1024)}\n` +
        '{"timestamp":"2026-07-21T20:01:00.000Z","type":"response_item","payload":{"type":"reasoning"}}\n',
    );
    annotated = await index.annotate(snapshotFor(threadId, false), startedAt + 61_000);
    const retained = annotated.hostSessions?.find((session) => session.threadId === threadId);
    assert.deepEqual(
      { workStartedAt: retained?.workStartedAt, workStartRevision: retained?.workStartRevision },
      { workStartedAt: startedAt, workStartRevision: 0 },
    );

    const expired = await index.annotate(snapshotFor(threadId, false), startedAt + 61_001 + 24 * 60 * 60_000);
    assert.equal(expired.hostSessions?.find((session) => session.threadId === threadId)?.workStartedAt, undefined);

    const cold = await new CodexSessionOwnershipIndex([root], 0).annotate(
      snapshotFor(threadId, false),
      startedAt + 62_000,
    );
    const coldSession = cold.hostSessions?.find((session) => session.threadId === threadId);
    assert.equal(coldSession?.workStartedAt, undefined);
    assert.equal(coldSession?.workStartRevision, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tracked off-six catalog candidates receive the exact owner's work-start pair", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-work-start-catalog-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000013";
    await writeFile(
      join(root, `rollout-now-${threadId}.jsonl`),
      '{"timestamp":"2026-07-21T20:00:00.000Z","type":"event_msg","payload":{"type":"user_message"}}\n',
    );
    const value = snapshot();
    value.activeCatalog = {
      complete: true,
      candidates: [
        {
          threadKey: `local:${threadId}`,
          conversationId: threadId,
          title: "Off six",
          status: "working",
          selected: false,
          catalogIndex: 9,
        },
      ],
    };
    const annotated = await new CodexSessionOwnershipIndex([root], 0).annotate(
      value,
      Date.parse("2026-07-21T20:00:01.000Z"),
    );
    assert.equal(annotated.activeCatalog?.candidates[0]?.workStartedAt, Date.parse("2026-07-21T20:00:00.000Z"));
    assert.equal(annotated.activeCatalog?.candidates[0]?.workStartRevision, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an old completion uses its event timestamp and cannot flash as newly complete after a file touch", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-stale-completion-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000010";
    await writeFile(
      join(root, `rollout-now-${threadId}.jsonl`),
      '{"timestamp":"2026-07-21T19:00:00.000Z","type":"event_msg","payload":{"type":"task_started"}}\n' +
        '{"timestamp":"2026-07-21T19:01:00.000Z","type":"event_msg","payload":{"type":"task_complete"}}\n' +
        '{"timestamp":"2026-07-21T20:00:00.000Z","type":"event_msg","payload":{"type":"thread_settings_applied"}}\n',
    );
    const now = Date.parse("2026-07-21T20:00:01.000Z");
    const annotated = await new CodexSessionOwnershipIndex([root], 0).annotate(snapshotFor(threadId, false), now);
    const session = annotated.hostSessions?.find((candidate) => candidate.threadId === threadId);
    assert.equal(session?.status, "idle");
    assert.equal(session?.activityAt, Date.parse("2026-07-21T19:01:00.000Z"));
    assert.equal(annotated.slots[0]!.status, "idle");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unchanged rollout parsing keeps freshness and invalidates on append, replacement, truncation and removal", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-rollout-invalidation-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000015";
    const path = join(root, `rollout-now-${threadId}.jsonl`);
    const now = Date.parse("2026-07-21T20:00:00.000Z");
    let complete = '{"timestamp":"2026-07-21T20:00:00.000Z","type":"event_msg","payload":{"type":"task_complete"}}\n';
    const working = '{"timestamp":"2026-07-21T20:00:00.000Z","type":"event_msg","payload":{"type":"task_started" }}\n';
    assert.equal(Buffer.byteLength(complete), Buffer.byteLength(working));
    await writeFile(path, complete);
    const index = new CodexSessionOwnershipIndex([root], 0);
    const value = snapshotFor(threadId, false);
    assert.equal((await index.annotate(value, now + 1)).slots[0]!.status, "complete");
    assert.equal((await index.annotate(value, now + 2)).slots[0]!.status, "complete");
    assert.equal((await index.annotate(value, now + 300_001)).slots[0]!.status, "idle");

    await appendFile(path, working);
    assert.equal((await index.annotate(value, now + 300_002)).slots[0]!.status, "working");
    complete = complete.replace("20:00:00", "20:05:00");
    await writeFile(path, complete);
    assert.equal((await index.annotate(value, now + 300_003)).slots[0]!.status, "complete");

    // Replacing a file may preserve its length and modification time. Its
    // identity must still invalidate the old parsed completion.
    const previous = await stat(path);
    const replacement = join(root, "replacement.jsonl");
    await writeFile(replacement, working);
    await utimes(replacement, previous.atime, previous.mtime);
    await rename(replacement, path);
    assert.equal((await index.annotate(value, now + 300_004)).slots[0]!.status, "working");
    await writeFile(path, "{}\n");
    assert.equal((await index.annotate(value, now + 300_005)).slots[0]!.status, "idle");
    await rm(path);
    const removed = await index.annotate(value, now + 300_006);
    assert.equal(removed.slots[0]!.ownedByHost, false);
    assert.equal(
      removed.hostSessions?.some((session) => session.threadId === threadId),
      false,
    );
    await writeFile(path, complete);
    assert.equal((await index.annotate(value, now + 300_007)).slots[0]!.status, "complete");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const failure of ["open error", "short read"] as const) {
  test(`an unchanged rollout is retried after a transient ${failure}`, async (context) => {
    const root = await mkdtemp(join(tmpdir(), "codex-deck-rollout-read-retry-"));
    const originalOpen = fs.open;
    let failNextRead = true;
    const mockedOpen = context.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      if (failNextRead && failure === "open error") {
        failNextRead = false;
        throw new Error("Synthetic transient read failure");
      }
      const handle = await originalOpen(...args);
      if (failNextRead) {
        failNextRead = false;
        const originalRead = handle.read.bind(handle);
        let truncated = false;
        context.mock.method(
          handle,
          "read",
          async (buffer: Buffer, offset: number, length: number, position: number) => {
            if (truncated) return { bytesRead: 0, buffer };
            truncated = true;
            return originalRead(buffer, offset, Math.floor(length / 2), position);
          },
        );
      }
      return handle;
    });
    syncBuiltinESMExports();
    try {
      const threadId = "10000000-0000-4000-8000-000000000016";
      await writeFile(
        join(root, `rollout-now-${threadId}.jsonl`),
        '{"type":"event_msg","payload":{"type":"task_started"}}\n',
      );
      const index = new CodexSessionOwnershipIndex([root], 0);
      const value = snapshotFor(threadId, false);
      assert.equal((await index.annotate(value, 1_000)).slots[0]!.status, "idle");
      assert.equal((await index.annotate(value, 1_001)).slots[0]!.status, "working");
    } finally {
      mockedOpen.mock.restore();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("a short read ending on a valid record without a newline is recognized and reread next time", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-short-tail-"));
  const originalOpen = fs.open;
  let opens = 0;
  const mockedOpen = context.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    opens += 1;
    const attempt = opens;
    const handle = await originalOpen(...args);
    const originalRead = handle.read.bind(handle);
    let truncated = false;
    context.mock.method(handle, "read", async (buffer: Buffer, offset: number, length: number, position: number) => {
      if (attempt === 1) {
        if (truncated) return { bytesRead: 0, buffer };
        truncated = true;
        return originalRead(buffer, offset, length - 1, position);
      }
      return originalRead(buffer, offset, length, position);
    });
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const threadId = "10000000-0000-4000-8000-000000000018";
    const now = Date.now();
    await writeFile(
      join(root, `rollout-now-${threadId}.jsonl`),
      '{"type":"event_msg","payload":{"type":"task_started"}}\n' +
        '{"type":"event_msg","payload":{"type":"task_complete"}}\n',
    );
    const index = new CodexSessionOwnershipIndex([root], 0);
    const value = snapshotFor(threadId, false);
    assert.equal((await index.annotate(value, now)).slots[0]!.status, "complete");
    assert.equal(opens, 1);
    assert.equal((await index.annotate(value, now + 1)).slots[0]!.status, "complete");
    assert.equal(opens, 2, "a short tail read is recognized but not cached");
    assert.equal((await index.annotate(value, now + 2)).slots[0]!.status, "complete");
    assert.equal(opens, 2, "the complete reread is cached");
  } finally {
    mockedOpen.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

test("lifecycle, work-start and context parsing share the first complete record boundary in a bounded tail", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-leading-record-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000019";
    const userStartedAt = Date.parse("2026-07-21T20:00:00.000Z");
    const completedAt = Date.parse("2026-07-21T20:00:01.000Z");
    const userMessage = JSON.stringify({
      timestamp: new Date(userStartedAt).toISOString(),
      type: "event_msg",
      payload: { type: "user_message" },
    });
    const taskComplete = JSON.stringify({
      timestamp: new Date(completedAt).toISOString(),
      type: "event_msg",
      payload: { type: "task_complete" },
    });
    const following = `${userMessage}\n${taskComplete}\n`;
    const targetTokenCountBytes = 512 * 1024 - Buffer.byteLength(`\n${following}`);
    const tokenCountRecord = {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { total_tokens: 90_000 },
          model_context_window: 100_000,
        },
      },
    };
    const tokenCountBase = JSON.stringify({ ...tokenCountRecord, pad: "" });
    const tokenCount = JSON.stringify({
      ...tokenCountRecord,
      pad: "p".repeat(targetTokenCountBytes - Buffer.byteLength(tokenCountBase)),
    });
    const leadingPrefix = "x".repeat(64);
    await writeFile(join(root, `rollout-now-${threadId}.jsonl`), `${leadingPrefix}${tokenCount}\n${following}`);
    const annotated = await new CodexSessionOwnershipIndex([root], 0).annotate(
      snapshotFor(threadId, false),
      completedAt + 1_000,
    );
    const session = annotated.hostSessions?.find((candidate) => candidate.threadId === threadId);
    assert.equal(session?.status, "complete");
    assert.equal(session?.activityAt, completedAt);
    assert.equal(session?.workStartedAt, userStartedAt);
    assert.equal(session?.workStartRevision, Buffer.byteLength(`${leadingPrefix}${tokenCount}\n`));
    assert.equal(session?.completionRevision, Buffer.byteLength(`${leadingPrefix}${tokenCount}\n${userMessage}\n`));
    assert.equal(session?.contextUsedPercent, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a nonzero-offset 512 KiB tail without newlines supplies no record until a following record is confirmed", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-unbounded-tail-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000020";
    const path = join(root, `rollout-now-${threadId}.jsonl`);
    const now = Date.parse("2026-07-21T20:00:00.000Z");
    const prefix = "x".repeat(37);
    const completeBase = JSON.stringify({
      timestamp: new Date(now - 5_000).toISOString(),
      type: "event_msg",
      payload: { type: "task_complete" },
      pad: "",
    });
    const unboundedComplete = JSON.stringify({
      timestamp: new Date(now - 5_000).toISOString(),
      type: "event_msg",
      payload: { type: "task_complete" },
      pad: "p".repeat(512 * 1024 - Buffer.byteLength(completeBase)),
    });
    await writeFile(path, prefix + unboundedComplete);
    const index = new CodexSessionOwnershipIndex([root], 0);
    const value = snapshotFor(threadId, false);
    const orphan = (await index.annotate(value, now)).hostSessions?.find(
      (candidate) => candidate.threadId === threadId,
    );
    assert.equal(orphan?.status, "idle");
    assert.equal(orphan?.completionRevision, undefined);
    assert.equal(orphan?.workStartedAt, undefined);
    assert.equal(orphan?.contextUsedPercent, undefined);

    const startedAt = Date.parse("2026-07-21T20:00:03.000Z");
    const following = JSON.stringify({
      timestamp: new Date(startedAt).toISOString(),
      type: "event_msg",
      payload: { type: "user_message" },
    });
    const previousSize = Buffer.byteLength(prefix + unboundedComplete);
    await appendFile(path, `\n${following}`);
    const session = (await index.annotate(value, now + 1_000)).hostSessions?.find(
      (candidate) => candidate.threadId === threadId,
    );
    assert.equal(session?.status, "idle");
    assert.equal(session?.workStartedAt, startedAt);
    assert.equal(session?.workStartRevision, previousSize + 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const change of ["replacement", "append"] as const) {
  test(`a rollout ${change} between scan and open is retried before successful reuse`, async (context) => {
    const root = await mkdtemp(join(tmpdir(), "codex-deck-rollout-scan-race-"));
    const threadId = "10000000-0000-4000-8000-000000000017";
    const path = join(root, `rollout-now-${threadId}.jsonl`);
    const originalOpen = fs.open;
    let changeBeforeOpen = true;
    let reads = 0;
    const complete = '{"type":"event_msg","payload":{"type":"task_complete"}}\n';
    const mockedOpen = context.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      if (changeBeforeOpen) {
        changeBeforeOpen = false;
        if (change === "replacement") {
          await writeFile(`${path}.replacement`, complete);
          await rename(`${path}.replacement`, path);
        } else {
          await appendFile(path, complete);
        }
      }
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
      await writeFile(path, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
      const index = new CodexSessionOwnershipIndex([root], 0);
      const value = snapshotFor(threadId, false);
      assert.equal((await index.annotate(value, Date.now())).slots[0]!.status, "complete");
      assert.equal((await index.annotate(value, Date.now() + 1)).slots[0]!.status, "complete");
      assert.equal(reads, 2, "a raced read is retried once");
      assert.equal((await index.annotate(value, Date.now() + 2)).slots[0]!.status, "complete");
      assert.equal(reads, 2);
    } finally {
      mockedOpen.mock.restore();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("rollout token counts expose bounded per-thread context usage without task content", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-context-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000006";
    const tokenCount = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { total_tokens: 99_999_999 },
          last_token_usage: { total_tokens: 80_000 },
          model_context_window: 100_000,
        },
      },
    });
    await writeFile(join(root, `rollout-now-${threadId}.jsonl`), `${tokenCount}\n`);
    const value = snapshotFor(threadId, false);
    const annotated = await new CodexSessionOwnershipIndex([root], 60_000).annotate(value);
    assert.equal(annotated.slots[0]!.contextUsedPercent, 80);
    assert.equal(annotated.hostSessions?.find((session) => session.threadId === threadId)?.contextUsedPercent, 80);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("token counts are recognized regardless of JSON colon spacing and later messages cannot override them", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-context-spacing-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const variants = [
    ["compact", ":"],
    ["spaced", ": "],
    ["tab", ":\t"],
  ] as const;
  for (const [index, [name, separator]] of variants.entries()) {
    const threadId = `30000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
    const path = join(root, `rollout-${name}-${threadId}.jsonl`);
    const record = `{"type"${separator}"event_msg","payload":{"type"${separator}"token_count","info":{"last_token_usage":{"total_tokens"${separator}80000},"model_context_window"${separator}100000}}}\n`;
    await writeFile(path, `${record}{"type":"event_msg","payload":{"type":"user_message","message":"token_count"}}\n`);
    const annotated = await new CodexSessionOwnershipIndex([root], 60_000).annotate(snapshotFor(threadId, false));
    assert.equal(annotated.slots[0]!.contextUsedPercent, 80, `${name} spacing exposes the literal percentage`);
    assert.equal(
      annotated.hostSessions?.find((session) => session.threadId === threadId)?.contextUsedPercent,
      80,
      `${name} spacing keeps the same host percentage`,
    );
  }
});

test("a renderer turn_context after task_complete does not resurrect a finished task", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-lifecycle-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000007";
    const path = join(root, `rollout-now-${threadId}.jsonl`);
    await writeFile(
      path,
      '{"type":"event_msg","payload":{"type":"task_started"}}\n' +
        '{"type":"event_msg","payload":{"type":"task_complete"}}\n' +
        '{"type":"turn_context","payload":{"type":"turn_context"}}\n',
    );
    const index = new CodexSessionOwnershipIndex([root], 0);
    let state = await index.annotate(snapshotFor(threadId, false), Date.now());
    assert.equal(state.hostSessions?.find((session) => session.threadId === threadId)?.status, "complete");

    await appendFile(path, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    state = await index.annotate(snapshotFor(threadId, false), Date.now() + 1);
    assert.equal(state.hostSessions?.find((session) => session.threadId === threadId)?.status, "working");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a turn_aborted returns an owned task to idle until the next task_started", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-aborted-turn-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000014";
    const path = join(root, `rollout-now-${threadId}.jsonl`);
    await writeFile(
      path,
      '{"type":"event_msg","payload":{"type":"task_started"}}\n' +
        '{"type":"event_msg","payload":{"type":"turn_aborted"}}\n',
    );
    const index = new CodexSessionOwnershipIndex([root], 0);
    let state = await index.annotate(snapshotFor(threadId, false), Date.now());
    assert.equal(state.hostSessions?.find((session) => session.threadId === threadId)?.status, "idle");
    assert.equal(state.slots[0]!.status, "idle");

    await appendFile(path, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    state = await index.annotate(snapshotFor(threadId, false), Date.now() + 1);
    assert.equal(state.hostSessions?.find((session) => session.threadId === threadId)?.status, "working");
    assert.equal(state.slots[0]!.status, "working");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("acknowledging a completion survives later file touches but a new completion becomes unread", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-completion-ack-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000003";
    const path = join(root, `rollout-now-${threadId}.jsonl`);
    await writeFile(path, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');
    const index = new CodexSessionOwnershipIndex([root], 0);
    const first = await index.annotate(snapshotFor(threadId, false), Date.now());
    assert.equal(first.hostSessions?.find((session) => session.threadId === threadId)?.status, "complete");

    const selected = await index.annotate(snapshotFor(threadId, true), Date.now() + 1);
    assert.equal(selected.hostSessions?.find((session) => session.threadId === threadId)?.status, "idle");
    await appendFile(path, '{"type":"event_msg","payload":{"type":"thread_opened"}}\n');
    const afterTouch = await index.annotate(snapshotFor(threadId, false), Date.now() + 2);
    assert.equal(afterTouch.hostSessions?.find((session) => session.threadId === threadId)?.status, "idle");

    await appendFile(
      path,
      '{"type":"event_msg","payload":{"type":"agent_reasoning"}}\n{"type":"event_msg","payload":{"type":"task_complete"}}\n',
    );
    const nextCompletion = await index.annotate(snapshotFor(threadId, false), Date.now() + 3);
    assert.equal(nextCompletion.hostSessions?.find((session) => session.threadId === threadId)?.status, "complete");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the active renderer task acknowledges completion outside the six Micro slots", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-active-thread-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000004";
    const path = join(root, `rollout-now-${threadId}.jsonl`);
    await writeFile(path, '{"type":"event_msg","payload":{"type":"agent_reasoning"}}\n');
    const index = new CodexSessionOwnershipIndex([root], 0);
    const value = snapshot();
    value.activeThreadKey = `local:${threadId}`;
    assert.equal(
      (await index.annotate(value, Date.now())).hostSessions?.find((session) => session.threadId === threadId)?.status,
      "working",
    );
    await appendFile(path, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');
    assert.equal(
      (await index.annotate(value, Date.now() + 1)).hostSessions?.find((session) => session.threadId === threadId)
        ?.status,
      "idle",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("owned rollout lifecycle clears stale native working and unread colors", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-native-status-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000008";
    const path = join(root, `rollout-now-${threadId}.jsonl`);
    await writeFile(path, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');
    const index = new CodexSessionOwnershipIndex([root], 0);
    const value = snapshotFor(threadId, false);
    value.slots[0]!.status = "working";
    assert.equal((await index.annotate(value, Date.now())).slots[0]!.status, "complete");

    value.activeThreadKey = `local:${threadId}`;
    value.slots[0]!.status = "unread";
    const active = await index.annotate(value, Date.now() + 1);
    assert.equal(active.hostSessions?.find((session) => session.threadId === threadId)?.status, "idle");
    assert.equal(active.slots[0]!.status, "idle");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unterminated rollout older than 15 minutes yields to the native status", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-unterminated-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000020";
    await writeFile(
      join(root, `rollout-now-${threadId}.jsonl`),
      '{"timestamp":"2026-07-21T20:00:00.000Z","type":"event_msg","payload":{"type":"task_started"}}\n',
    );
    const index = new CodexSessionOwnershipIndex([root], 0);
    for (const [at, native, slotStatus, sessionStatus] of [
      ["2026-07-21T20:15:00.000Z", "idle", "working", "working"],
      ["2026-07-21T20:15:00.001Z", "idle", "idle", "idle"],
      ["2026-07-21T20:15:00.001Z", "working", "working", "idle"],
    ] as const) {
      const value = snapshotFor(threadId, false);
      value.slots[0]!.status = native;
      const annotated = await index.annotate(value, Date.parse(at));
      assert.equal(annotated.slots[0]!.ownedByHost, true);
      assert.equal(annotated.slots[0]!.status, slotStatus, `native ${native} at ${at}`);
      assert.equal(annotated.hostSessions?.find((item) => item.threadId === threadId)?.status, sessionStatus);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an owned idle session preserves native attention as input", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-owned-attention-"));
  try {
    const threadId = "10000000-0000-4000-8000-000000000019";
    await writeFile(
      join(root, `rollout-now-${threadId}.jsonl`),
      '{"type":"event_msg","payload":{"type":"task_started"}}\n' +
        '{"type":"event_msg","payload":{"type":"turn_aborted"}}\n',
    );
    const value = snapshotFor(threadId, false);
    value.slots[0]!.status = "attention";
    const annotated = await new CodexSessionOwnershipIndex([root], 0).annotate(value, 1_000);
    const session = annotated.hostSessions?.find((session) => session.threadId === threadId);
    assert.equal(annotated.slots[0]!.ownedByHost, true);
    assert.equal(session?.status, "idle");
    assert.equal(annotated.slots[0]!.status, "attention");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("catalog ownership uses only trusted conversation ids and selected catalog tasks acknowledge completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-catalog-ownership-"));
  try {
    const conversationId = "10000000-0000-4000-8000-000000000088";
    const temporarySuffix = "10000000-0000-4000-8000-000000000089";
    await writeFile(
      join(root, `rollout-now-${conversationId}.jsonl`),
      '{"type":"event_msg","payload":{"type":"task_complete"}}\n',
    );
    await writeFile(
      join(root, `rollout-now-${temporarySuffix}.jsonl`),
      '{"type":"event_msg","payload":{"type":"task_complete"}}\n',
    );
    const index = new CodexSessionOwnershipIndex([root], 0);
    const value = snapshot();
    value.activeCatalog = {
      complete: true,
      candidates: [
        {
          threadKey: `local:${conversationId}`,
          conversationId,
          title: "Owned",
          status: "unread",
          selected: true,
          catalogIndex: 7,
        },
        {
          threadKey: `local:client-new-thread:${temporarySuffix}`,
          title: "Temporary",
          status: "working",
          selected: true,
          catalogIndex: 8,
        },
      ],
    };

    const annotated = await index.annotate(value, Date.now());
    assert.equal(annotated.activeCatalog!.candidates[0]!.ownedByHost, true);
    assert.equal(annotated.activeCatalog!.candidates[0]!.status, "idle");
    assert.equal(annotated.activeCatalog!.candidates[1]!.ownedByHost, false);
    assert.equal(annotated.hostSessions!.find((session) => session.threadId === temporarySuffix)!.status, "complete");
    index.markOpened(`local:client-new-thread:${temporarySuffix}`, null);
    const afterDirectOpen = await index.annotate(value, Date.now() + 1);
    assert.equal(
      afterDirectOpen.hostSessions!.find((session) => session.threadId === temporarySuffix)!.status,
      "complete",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("temporary aliases share a UUID suffix without owning or acknowledging the canonical rollout", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-temporary-alias-"));
  try {
    const canonical = "10000000-0000-4000-8000-000000000092";
    const startedAt = Date.parse("2026-07-21T20:00:00.000Z");
    const now = Date.parse("2026-07-21T20:00:02.000Z");
    const temporaryKey = `local:client-new-thread:${canonical}`;
    await writeFile(
      join(root, `rollout-now-${canonical}.jsonl`),
      '{"timestamp":"2026-07-21T20:00:00.000Z","type":"event_msg","payload":{"type":"user_message"}}\n' +
        '{"timestamp":"2026-07-21T20:00:01.000Z","type":"event_msg","payload":{"type":"task_complete"}}\n',
    );
    const value = snapshot();
    value.slots[0] = { ...value.slots[0]!, threadKey: `local:${canonical}`, status: "unread", selected: false };
    value.slots[1] = { ...value.slots[1]!, threadKey: temporaryKey, status: "working", selected: true };
    const index = new CodexSessionOwnershipIndex([root], 0);
    let annotated = await index.annotate(value, now);
    const canonicalSession = () => annotated.hostSessions?.find((session) => session.threadId === canonical);
    assert.equal(annotated.slots[0]!.ownedByHost, true);
    assert.equal(annotated.slots[0]!.status, "unread");
    assert.equal(annotated.slots[0]!.workStartedAt, startedAt);
    assert.equal(annotated.slots[0]!.workStartRevision, 0);
    assert.equal(canonicalSession()?.status, "complete");
    assert.equal(annotated.slots[1]!.ownedByHost, false);
    assert.equal(annotated.slots[1]!.status, "working");
    assert.equal(annotated.slots[1]!.workStartedAt, undefined);
    assert.equal(annotated.slots[1]!.workStartRevision, undefined);

    value.slots[1]!.selected = false;
    value.activeThreadKey = temporaryKey;
    annotated = await index.annotate(value, now + 1);
    assert.equal(canonicalSession()?.status, "complete");
    assert.equal(annotated.slots[0]!.status, "unread");

    delete value.activeThreadKey;
    index.markOpened(temporaryKey);
    annotated = await index.annotate(value, now + 2);
    assert.equal(canonicalSession()?.status, "complete");
    assert.equal(annotated.slots[0]!.status, "unread");

    index.markOpened(temporaryKey, canonical);
    annotated = await index.annotate(value, now + 3);
    assert.equal(canonicalSession()?.status, "idle");
    assert.equal(annotated.slots[0]!.status, "idle");

    const selectedExact = new CodexSessionOwnershipIndex([root], 0);
    value.slots[1]!.selected = false;
    value.slots[0]!.selected = true;
    annotated = await selectedExact.annotate(value, now + 4);
    assert.equal(canonicalSession()?.status, "idle");
    assert.equal(annotated.slots[0]!.status, "idle");

    const openedExact = new CodexSessionOwnershipIndex([root], 0);
    value.slots[0]!.selected = false;
    annotated = await openedExact.annotate(value, now + 5);
    assert.equal(canonicalSession()?.status, "complete");
    openedExact.markOpened(`local:${canonical}`);
    annotated = await openedExact.annotate(value, now + 6);
    assert.equal(canonicalSession()?.status, "idle");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing tracked catalog identity is negatively cached until the planned refresh", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-negative-cache-"));
  try {
    const index = new CodexSessionOwnershipIndex([root], 60_000);
    const scan = context.mock.method(fs, "readdir");
    syncBuiltinESMExports();
    context.after(() => {
      scan.mock.restore();
      syncBuiltinESMExports();
    });
    const value = snapshot();
    value.activeCatalog = {
      complete: true,
      candidates: [
        {
          threadKey: "remote:10000000-0000-4000-8000-000000000090",
          conversationId: "10000000-0000-4000-8000-000000000090",
          title: "Remote only",
          status: "working",
          selected: false,
          catalogIndex: 0,
        },
      ],
    };

    await index.annotate(value, 1_000);
    await index.annotate(value, 1_001);
    assert.equal(scan.mock.callCount(), 1);
    await index.annotate(value, 61_000);
    assert.equal(scan.mock.callCount(), 2, "the planned refresh scans again");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tracked catalogs beyond the cache bound keep all outcomes and the newest duplicate", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-tracked-old-"));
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
    const now = Date.parse("2026-07-21T20:00:00.000Z");
    const ids = Array.from({ length: 520 }, (_, index) => `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
    for (const [index, id] of ids.entries()) {
      const path = join(root, `rollout-now-${id}.jsonl`);
      await writeFile(
        path,
        `{"timestamp":"2026-07-21T20:00:00.000Z","type":"event_msg","payload":{"type":"${index % 2 ? "task_complete" : "task_started"}"}}\n`,
      );
      await utimes(path, now / 1000, index === 0 ? 1 : (now - 520 + index) / 1000);
    }
    const duplicate = join(root, `rollout-old-${ids[0]}.jsonl`);
    await writeFile(duplicate, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');
    await utimes(duplicate, 0.5, 0.5);
    const value = snapshot();
    value.activeCatalog = {
      complete: true,
      candidates: ids.map((id, catalogIndex) => ({
        threadKey: `local:${id}`,
        conversationId: id,
        title: "Tracked",
        status: "working",
        selected: false,
        catalogIndex,
      })),
    };

    const index = new CodexSessionOwnershipIndex([root], 0);
    const annotated = await index.annotate(value, now + 1);
    assert.deepEqual(
      annotated.hostSessions?.map((session) => session.threadId),
      ids.slice(-128).reverse(),
    );
    assert.deepEqual(
      annotated.activeCatalog?.candidates.map((candidate) => [candidate.ownedByHost, candidate.status]),
      ids.map((_, index) => [true, index % 2 ? "complete" : "working"]),
    );
    assert.equal(reads, 520);
    reads = 0;
    assert.deepEqual(await index.annotate(value, now + 2), annotated);
    // At most 512 successful tails may be retained, regardless of which
    // concurrent reads finish first. Unchanged retained tails must be reused.
    assert.ok(reads >= 8 && reads < 520, `expected bounded successful reuse, observed ${reads} reads`);
  } finally {
    mockedOpen.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

test("a readable primary root survives an archive root replaced by a regular file", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-archive-file-"));
  const primary = join(root, "sessions");
  const archive = join(root, "archived_sessions");
  const liveId = "10000000-0000-4000-8000-000000000021";
  const archivedId = "10000000-0000-4000-8000-000000000022";
  const value = snapshot();
  value.slots[0] = { ...value.slots[0]!, threadKey: `local:${liveId}`, selected: false };
  value.slots[1] = { ...value.slots[1]!, threadKey: `local:${archivedId}`, selected: false };
  try {
    await mkdir(primary);
    await mkdir(archive);
    await writeFile(
      join(primary, `rollout-now-${liveId}.jsonl`),
      '{"type":"event_msg","payload":{"type":"task_started"}}\n',
    );
    await writeFile(
      join(archive, `rollout-old-${archivedId}.jsonl`),
      '{"type":"event_msg","payload":{"type":"task_started"}}\n',
    );
    const index = new CodexSessionOwnershipIndex([primary, archive], 0);
    const before = await index.annotate(value, 1_000);
    assert.equal(before.slots[0]!.ownedByHost, true);
    assert.equal(before.slots[1]!.ownedByHost, true);
    assert.equal(
      before.hostSessions?.some((session) => session.threadId === archivedId),
      true,
    );

    await rm(archive, { recursive: true });
    await writeFile(archive, "not a directory");

    const after = await index.annotate(value, 1_001);
    assert.equal(after.slots[0]!.ownedByHost, true);
    assert.equal(after.slots[0]!.status, "working");
    assert.equal(after.slots[1]!.ownedByHost, false);
    assert.equal(
      after.hostSessions?.some((session) => session.threadId === archivedId),
      false,
    );
    assert.equal(after.hostSessions?.find((session) => session.threadId === liveId)?.status, "working");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an inaccessible archive root is contained while a live session stays annotated", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-archive-eacces-"));
  const primary = join(root, "sessions");
  const archive = join(root, "archived_sessions");
  const liveId = "10000000-0000-4000-8000-000000000023";
  const archivedId = "10000000-0000-4000-8000-000000000024";
  const value = snapshot();
  value.slots[0] = { ...value.slots[0]!, threadKey: `local:${liveId}`, selected: false };
  value.slots[1] = { ...value.slots[1]!, threadKey: `local:${archivedId}`, selected: false };
  let failArchive = false;
  let archiveErrorCode = "EACCES";
  const originalReaddir = fs.readdir;
  const mockedReaddir = context.mock.method(fs, "readdir", (async (...args: Parameters<typeof fs.readdir>) => {
    if (failArchive && String(args[0]) === archive) {
      throw Object.assign(new Error(`synthetic ${archiveErrorCode}`), { code: archiveErrorCode });
    }
    return originalReaddir(...args);
  }) as typeof fs.readdir);
  syncBuiltinESMExports();
  try {
    await mkdir(primary);
    await mkdir(archive);
    await writeFile(
      join(primary, `rollout-now-${liveId}.jsonl`),
      '{"type":"event_msg","payload":{"type":"task_started"}}\n',
    );
    await writeFile(
      join(archive, `rollout-old-${archivedId}.jsonl`),
      '{"type":"event_msg","payload":{"type":"task_started"}}\n',
    );
    const index = new CodexSessionOwnershipIndex([primary, archive], 0);
    const before = await index.annotate(value, 2_000);
    assert.equal(before.slots[0]!.ownedByHost, true);
    assert.equal(before.slots[1]!.ownedByHost, true);

    failArchive = true;
    const after = await index.annotate(value, 2_001);
    assert.equal(after.slots[0]!.ownedByHost, true);
    assert.equal(after.slots[0]!.status, "working");
    assert.equal(after.slots[1]!.ownedByHost, false);
    assert.equal(
      after.hostSessions?.some((session) => session.threadId === archivedId),
      false,
    );

    archiveErrorCode = "EIO";
    await assert.rejects(
      index.annotate(value, 2_002),
      (error: NodeJS.ErrnoException) => error.code === "EIO",
      "unexpected archive errors are preserved",
    );
  } finally {
    mockedReaddir.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

test("a primary root failure remains observable", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-primary-failure-"));
  const primary = join(root, "sessions");
  const archive = join(root, "archived_sessions");
  try {
    await mkdir(archive);
    await writeFile(primary, "not a directory");
    const index = new CodexSessionOwnershipIndex([primary, archive], 0);
    await assert.rejects(index.annotate(snapshot(), 3_000), (error: NodeJS.ErrnoException) => error.code === "ENOTDIR");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function snapshot(): MicroSnapshot {
  return {
    slots: Array.from({ length: 6 }, (_, id) => ({
      id,
      threadKey: `local:${id === 0 ? owned : id === 1 ? mirrored : `00000000-0000-4000-8000-00000000000${id}`}`,
      title: `Task ${id + 1}`,
      status: "idle",
      selected: false,
    })),
    layout: {
      version: 1,
      slots: {
        ACT06: { keycapId: "FAST" },
        ACT07: { keycapId: "APPR" },
        ACT08: { keycapId: "REJ" },
        ACT09: { keycapId: "SPLIT" },
        ACT10_ACT11: { keycapId: "CODEX" },
        ACT12: { keycapId: "CODEX" },
      },
      analogStick: { up: {}, right: {}, down: {}, left: {} },
    },
    agentSource: "recent",
    lightingAutoOff: "3-minutes",
    theme: "dark",
  };
}

function snapshotFor(threadId: string, selected: boolean): MicroSnapshot {
  const value = snapshot();
  value.slots[0] = { ...value.slots[0]!, threadKey: `local:${threadId}`, selected };
  return value;
}

test("fork retains committed acknowledgements, work starts and parsed tails without sharing mutable maps", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-ownership-fork-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  context.after(syncBuiltinESMExports);
  const thread = "10000000-0000-4000-8000-000000000002";
  const path = join(root, `rollout-now-${thread}.jsonl`);
  const now = Date.now();
  const started = now - 1_000;
  await writeFile(
    path,
    JSON.stringify({
      timestamp: new Date(started).toISOString(),
      type: "event_msg",
      payload: { type: "user_message" },
    }) +
      "\n" +
      JSON.stringify({
        timestamp: new Date(now).toISOString(),
        type: "event_msg",
        payload: { type: "task_complete" },
      }) +
      "\n",
  );
  let opens = 0;
  const original = fs.open;
  context.mock.method(fs, "open", (async (...args: Parameters<typeof fs.open>) => {
    opens++;
    return original(...args);
  }) as typeof fs.open);
  syncBuiltinESMExports();
  const index = new CodexSessionOwnershipIndex([root], 0);
  await index.annotate(snapshotFor(thread, false), now);
  const unacknowledged = index.fork();
  index.markOpened(thread);
  const sibling = await unacknowledged.annotate(snapshotFor(thread, false), now + 1);
  assert.equal(
    sibling.hostSessions?.find((item) => item.threadId === thread)?.status,
    "complete",
    "late old acknowledgements do not mutate a fork",
  );
  const retained = index.fork();
  const result = await retained.annotate(snapshotFor(thread, false), now + 2);
  assert.equal(result.hostSessions?.find((item) => item.threadId === thread)?.status, "idle");
  assert.equal(result.hostSessions?.find((item) => item.threadId === thread)?.workStartedAt, started);
  assert.equal(opens, 1, "unchanged tail is cached across both forks and rescans");
  await appendFile(
    path,
    "x".repeat(520 * 1024) +
      "\n" +
      JSON.stringify({
        timestamp: new Date(now + 3).toISOString(),
        type: "response_item",
        payload: { type: "reasoning" },
      }) +
      "\n",
  );
  const rollover = await retained.annotate(snapshotFor(thread, false), now + 4);
  assert.equal(rollover.hostSessions?.find((item) => item.threadId === thread)?.workStartedAt, started);
  assert.equal(rollover.hostSessions?.find((item) => item.threadId === thread)?.workStartRevision, 0);
});

test("fork during a newly discovered rollout read inherits only committed ownership and cached metadata", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-ownership-pending-fork-"));
  const committed = "10000000-0000-4000-8000-000000000002";
  const discovered = "10000000-0000-4000-8000-000000000003";
  const committedPath = join(root, `rollout-now-${committed}.jsonl`);
  const discoveredPath = join(root, `rollout-now-${discovered}.jsonl`);
  const now = Date.now();
  const started = now - 1_000;
  await writeFile(
    committedPath,
    JSON.stringify({
      timestamp: new Date(started).toISOString(),
      type: "event_msg",
      payload: { type: "user_message" },
    }) +
      "\n" +
      JSON.stringify({
        timestamp: new Date(now).toISOString(),
        type: "event_msg",
        payload: { type: "task_complete" },
      }) +
      "\n",
  );
  let releaseRead!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let readReached!: () => void;
  const reading = new Promise<void>((resolve) => {
    readReached = resolve;
  });
  let committedReads = 0;
  const originalOpen = fs.open;
  const mockedOpen = context.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    const handle = await originalOpen(...args);
    const originalRead = handle.read.bind(handle);
    context.mock.method(handle, "read", async (...values: Parameters<typeof handle.read>) => {
      if (String(args[0]) === committedPath) committedReads++;
      if (String(args[0]) === discoveredPath) {
        readReached();
        await held;
      }
      return originalRead(...values);
    });
    return handle;
  });
  syncBuiltinESMExports();
  let pending: Promise<MicroSnapshot> | undefined;
  context.after(async () => {
    releaseRead();
    await pending;
    mockedOpen.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const index = new CodexSessionOwnershipIndex([root], 60_000);
  await index.annotate(snapshotFor(committed, true), now);
  await writeFile(discoveredPath, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
  pending = index.annotate(snapshotFor(discovered, false), now + 1);
  await reading;
  const fork = index.fork();
  const value = snapshotFor(committed, false);
  // An idle catalog candidate asks for ownership without forcing a new scan.
  value.activeCatalog = {
    complete: true,
    candidates: [
      {
        threadKey: `local:${discovered}`,
        conversationId: discovered,
        title: "Discovered but uncommitted",
        status: "idle",
        selected: false,
        catalogIndex: 0,
      },
    ],
  };
  const inherited = await fork.annotate(value, now + 2);
  assert.equal(
    inherited.activeCatalog?.candidates[0]?.ownedByHost,
    false,
    "a discovered filename cannot become owned before its metadata read commits",
  );
  assert.equal(inherited.slots[0]?.ownedByHost, true);
  const session = inherited.hostSessions?.find((item) => item.threadId === committed);
  assert.equal(session?.status, "idle", "the exact committed completion remains acknowledged");
  assert.equal(session?.workStartedAt, started);
  assert.equal(session?.workStartRevision, 0);
  assert.equal(
    inherited.hostSessions?.some((item) => item.threadId === discovered),
    false,
  );
  releaseRead();
  assert.equal((await pending).slots[0]?.ownedByHost, true, "the retired index finishes its own discovered session");
  assert.deepEqual(
    await fork.annotate(value, now + 3),
    inherited,
    "late file reads cannot alter the fork's committed observations",
  );
  await rm(discoveredPath);
  const rescanned = await fork.annotate(value, now + 60_001);
  assert.equal(rescanned.hostSessions?.find((item) => item.threadId === committed)?.status, "idle");
  assert.equal(rescanned.hostSessions?.find((item) => item.threadId === committed)?.workStartedAt, started);
  assert.equal(rescanned.hostSessions?.find((item) => item.threadId === committed)?.workStartRevision, 0);
  assert.equal(rescanned.activeCatalog?.candidates[0]?.ownedByHost, false);
  assert.equal(committedReads, 1, "the fork reuses the fully committed successful tail after a real rescan");
});

test("high-count rollout reads bound peak concurrent open descriptors to the batch size", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-bounded-fd-"));
  const now = Date.parse("2026-07-21T20:00:00.000Z");
  const totalFiles = 160;
  const ids = Array.from(
    { length: totalFiles },
    (_, index) => `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  );
  const originalOpen = fs.open;
  let openNow = 0;
  let peakOpen = 0;
  let totalOpens = 0;
  const mockedOpen = context.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    const handle = await originalOpen(...args);
    openNow += 1;
    totalOpens += 1;
    if (openNow > peakOpen) peakOpen = openNow;
    const originalRead = handle.read.bind(handle);
    context.mock.method(handle, "read", async (...values: Parameters<typeof handle.read>) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return originalRead(...values);
    });
    const originalClose = handle.close.bind(handle);
    let closed = false;
    context.mock.method(handle, "close", async () => {
      try {
        return await originalClose();
      } finally {
        if (!closed) {
          closed = true;
          openNow -= 1;
        }
      }
    });
    return handle;
  });
  syncBuiltinESMExports();
  try {
    for (const [index, id] of ids.entries()) {
      const path = join(root, `rollout-now-${id}.jsonl`);
      await writeFile(
        path,
        `{"timestamp":"2026-07-21T20:00:00.000Z","type":"event_msg","payload":{"type":"${index % 2 ? "task_complete" : "task_started"}"}}\n`,
      );
      await utimes(path, now / 1000, (now - totalFiles + index) / 1000);
    }
    const value = snapshot();
    value.activeCatalog = {
      complete: true,
      candidates: ids.map((id, catalogIndex) => ({
        threadKey: `local:${id}`,
        conversationId: id,
        title: `Session ${catalogIndex}`,
        status: "working",
        selected: false,
        catalogIndex,
      })),
    };
    const annotated = await new CodexSessionOwnershipIndex([root], 0).annotate(value, now + 1);
    assert.equal(totalOpens, totalFiles);
    assert.equal(openNow, 0, "all opened descriptors must be closed");
    assert.ok(peakOpen >= 2 && peakOpen <= 16, `expected peak concurrent FDs in [2, 16], observed ${peakOpen}`);
    assert.equal(annotated.hostSessions?.length, 128);
    assert.deepEqual(
      annotated.activeCatalog?.candidates.map((candidate) => [candidate.ownedByHost, candidate.status]),
      ids.map((_, index) => [true, index % 2 ? "complete" : "working"]),
    );
  } finally {
    mockedOpen.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

test("annotate rejects symlinked rollouts and does not block on FIFOs, including TOCTOU swaps before open", {
  skip: process.platform === "win32",
  timeout: 5_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-special-files-"));
  const sessionsDir = join(root, "sessions");
  const secretTarget = join(root, "secret-target.jsonl");
  const staticLinkId = "50000000-0000-4000-8000-000000000001";
  const staticFifoId = "50000000-0000-4000-8000-000000000002";
  const racedLinkId = "50000000-0000-4000-8000-000000000003";
  const racedFifoId = "50000000-0000-4000-8000-000000000004";
  const validId = "50000000-0000-4000-8000-000000000005";
  const racedLinkPath = join(sessionsDir, `rollout-now-${racedLinkId}.jsonl`);
  const racedFifoPath = join(sessionsDir, `rollout-now-${racedFifoId}.jsonl`);
  const originalOpen = fs.open;
  let swapLink = true;
  let swapFifo = true;
  let fifoReadCalls = 0;
  const mockedOpen = context.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    if (swapLink && String(args[0]) === racedLinkPath) {
      swapLink = false;
      await unlink(racedLinkPath);
      await symlink(secretTarget, racedLinkPath);
    }
    if (swapFifo && String(args[0]) === racedFifoPath) {
      swapFifo = false;
      await unlink(racedFifoPath);
      execFileSync("/usr/bin/mkfifo", [racedFifoPath]);
    }
    const handle = await originalOpen(...args);
    if (String(args[0]) === racedFifoPath) {
      const originalRead = handle.read.bind(handle);
      context.mock.method(handle, "read", async (...values: Parameters<typeof handle.read>) => {
        fifoReadCalls += 1;
        return originalRead(...values);
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(secretTarget, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    await symlink(secretTarget, join(sessionsDir, `rollout-now-${staticLinkId}.jsonl`));
    execFileSync("/usr/bin/mkfifo", [join(sessionsDir, `rollout-now-${staticFifoId}.jsonl`)]);
    await writeFile(racedLinkPath, "{}\n");
    await writeFile(racedFifoPath, "{}\n");
    await writeFile(
      join(sessionsDir, `rollout-now-${validId}.jsonl`),
      '{"type":"event_msg","payload":{"type":"task_started"}}\n',
    );
    const value = snapshot();
    value.slots[0] = { ...value.slots[0]!, threadKey: `local:${staticLinkId}`, selected: false };
    value.slots[1] = { ...value.slots[1]!, threadKey: `local:${staticFifoId}`, selected: false };
    value.slots[2] = { ...value.slots[2]!, threadKey: `local:${racedLinkId}`, selected: false };
    value.slots[3] = { ...value.slots[3]!, threadKey: `local:${racedFifoId}`, selected: false };
    value.slots[4] = { ...value.slots[4]!, threadKey: `local:${validId}`, selected: false };
    const now = Date.now();
    const index = new CodexSessionOwnershipIndex([sessionsDir], 0);
    const annotated = await index.annotate(value, now);

    assert.equal(annotated.slots[0]!.ownedByHost, false);
    assert.equal(annotated.slots[0]!.status, "idle");
    assert.equal(annotated.slots[1]!.ownedByHost, false);
    assert.equal(annotated.slots[1]!.status, "idle");
    assert.equal(annotated.slots[2]!.status, "idle", "TOCTOU symlink must not follow target");
    assert.equal(annotated.slots[3]!.status, "idle", "TOCTOU FIFO must fail closed without blocking");
    assert.equal(fifoReadCalls, 0, "non-regular descriptor must be rejected before read");
    assert.equal(annotated.slots[4]!.ownedByHost, true);
    assert.equal(annotated.slots[4]!.status, "working");

    await unlink(racedLinkPath);
    await unlink(racedFifoPath);
    await writeFile(racedLinkPath, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');
    await writeFile(racedFifoPath, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');
    const recovered = await index.annotate(value, now + 1);
    assert.equal(recovered.slots[2]!.status, "complete", "failed symlink read must not be cached");
    assert.equal(recovered.slots[3]!.status, "complete", "failed FIFO read must not be cached");
  } finally {
    mockedOpen.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

test("multi-chunk short reads reassemble the bounded tail accurately and cache the valid signature", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-multi-chunk-"));
  const threadId = "60000000-0000-4000-8000-000000000001";
  const path = join(root, `rollout-now-${threadId}.jsonl`);
  const startedAt = Date.parse("2026-07-21T20:00:00.000Z");
  const completedAt = Date.parse("2026-07-21T20:00:05.000Z");
  const padding = `${"p".repeat(520 * 1024)}\n`;
  const userLine = `${JSON.stringify({
    timestamp: new Date(startedAt).toISOString(),
    type: "event_msg",
    payload: { type: "user_message" },
  })}\n`;
  const tokenLine = `${JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { total_tokens: 72_000 },
        model_context_window: 100_000,
      },
    },
  })}\n`;
  const completeLine = `${JSON.stringify({
    timestamp: new Date(completedAt).toISOString(),
    type: "event_msg",
    payload: { type: "task_complete" },
  })}\n`;
  const originalOpen = fs.open;
  let opens = 0;
  let readCalls = 0;
  const mockedOpen = context.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    opens += 1;
    const handle = await originalOpen(...args);
    const originalRead = handle.read.bind(handle);
    context.mock.method(handle, "read", async (buffer: Buffer, offset: number, length: number, position: number) => {
      readCalls += 1;
      // 131_000 * 4 = 524_000, leaving 288 bytes in the final chunk across the tail JSON records.
      return originalRead(buffer, offset, Math.min(length, 131_000), position);
    });
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await writeFile(path, padding + userLine + tokenLine + completeLine);
    const index = new CodexSessionOwnershipIndex([root], 0);
    const value = snapshotFor(threadId, false);
    const first = await index.annotate(value, completedAt + 1_000);
    const session = first.hostSessions?.find((candidate) => candidate.threadId === threadId);
    assert.equal(opens, 1);
    assert.equal(readCalls, 5, "tail read must loop across multiple short-read chunks");
    assert.equal(session?.status, "complete");
    assert.equal(session?.activityAt, completedAt);
    assert.equal(session?.workStartedAt, startedAt);
    assert.equal(session?.workStartRevision, Buffer.byteLength(padding));
    assert.equal(session?.completionRevision, Buffer.byteLength(padding + userLine + tokenLine));
    assert.equal(session?.contextUsedPercent, 72);
    assert.equal(first.slots[0]!.status, "complete");
    assert.equal(first.slots[0]!.workStartedAt, startedAt);
    assert.equal(first.slots[0]!.contextUsedPercent, 72);

    const second = await index.annotate(value, completedAt + 2_000);
    assert.equal(opens, 1, "completed multi-chunk read must cache its valid signature");
    assert.equal(readCalls, 5);
    assert.equal(second.slots[0]!.status, "complete");
    assert.equal(second.slots[0]!.workStartedAt, startedAt);
    assert.equal(second.slots[0]!.contextUsedPercent, 72);
  } finally {
    mockedOpen.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});
