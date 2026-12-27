import assert from "node:assert/strict";
import test from "node:test";
import { LocalActivityIndex, MAX_ACKNOWLEDGED_COMPLETIONS, visualStatusFromMicro } from "#agents";
import { createMicroSnapshot, host } from "./support/micro-snapshot.js";

const snapshot = createMicroSnapshot();

test("single-host agent modes preserve Codex's native six-slot order", () => {
  for (const mode of ["recent", "priority", "pinned", "custom"] as const) {
    const pinned = structuredClone(snapshot);
    pinned.agentSource = mode;
    for (const slot of pinned.slots) {
      slot.status = "idle";
      slot.selected = false;
      slot.activityAt = slot.id;
    }
    const merged = new LocalActivityIndex().merge({ host, snapshot: pinned, observedAt: 1_000 }, 1_000);
    assert.deepEqual(
      merged.map((slot) => slot.threadKey),
      pinned.slots.map((slot) => slot.threadKey),
    );
    assert.deepEqual(
      merged.map((slot) => slot.id),
      [0, 1, 2, 3, 4, 5],
    );
  }
});

test("attention mirror outranks an idle mirror in both orders without changing ownership priority", () => {
  const conversationId = "00000000-0000-4000-8000-000000000092";
  const attentionKey = `remote:${conversationId}`;
  const idleKey = `local:${conversationId}`;
  const candidates = [
    {
      threadKey: attentionKey,
      conversationId,
      title: "Attention",
      status: "attention",
      selected: false,
      activityAt: 100,
      catalogIndex: 0,
    },
    {
      threadKey: idleKey,
      conversationId,
      title: "Idle",
      status: "idle",
      selected: false,
      activityAt: 900,
      catalogIndex: 1,
    },
  ];
  for (const ordered of [candidates, [...candidates].reverse()]) {
    const input = { host, snapshot: structuredClone(snapshot), observedAt: 2_000 };
    input.snapshot.activeCatalog = { complete: true, candidates: ordered };
    const merged = new LocalActivityIndex().mergeActiveCatalog(input, 2_000);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.threadKey, attentionKey);
    assert.equal(merged[0]!.status, "attention");
    assert.equal(visualStatusFromMicro(merged[0]!.status), "input");
  }
});

test("tracked local catalog ownership keeps work-start metadata without lending it to temporary aliases", () => {
  const shared = "00000000-0000-4000-8000-000000000091";
  const input = { host, snapshot: structuredClone(snapshot), observedAt: 2_000 };
  input.snapshot.activeCatalog = {
    complete: true,
    candidates: [
      {
        threadKey: `remote:${shared}`,
        conversationId: shared,
        title: "Mirror",
        status: "working",
        selected: false,
        catalogIndex: 7,
        ownedByHost: false,
        workStartedAt: 1_999,
        workStartRevision: 99,
      },
      {
        threadKey: `local:${shared}`,
        conversationId: shared,
        title: null,
        status: "working",
        selected: false,
        catalogIndex: 129,
        ownedByHost: true,
        workStartedAt: 1_800,
        workStartRevision: 7,
      },
    ],
  };
  const match = new LocalActivityIndex().mergeActiveCatalog(input, 2_000)[0];
  assert.equal(match?.workStartedAt, 1_800);
  assert.equal(match?.workStartRevision, 7);
  input.snapshot.activeCatalog.candidates[1]!.threadKey = `local:client-new-thread:${shared}`;
  delete input.snapshot.activeCatalog.candidates[1]!.conversationId;
  const temporary = new LocalActivityIndex()
    .mergeActiveCatalog(input, 2_000)
    .find((slot) => slot.threadKey?.includes("client-new-thread"));
  assert.equal(temporary?.workStartedAt, undefined);
  assert.equal(temporary?.workStartRevision, undefined);
});

test("temporary catalog aliases neither lend work starts nor acknowledge the canonical row", () => {
  const shared = "00000000-0000-4000-8000-000000000092";
  const temporaryKey = `local:client-new-thread:${shared}`;
  const input = { host, snapshot: structuredClone(snapshot), observedAt: 2_000 };
  input.snapshot.slots.forEach((slot) => {
    slot.selected = false;
    slot.status = "idle";
  });
  input.snapshot.hostSessions = [
    {
      threadId: shared,
      activityAt: 1_900,
      status: "complete",
      completionRevision: 10,
      workStartedAt: 1_800,
      workStartRevision: 7,
    },
  ];
  input.snapshot.activeCatalog = {
    complete: true,
    candidates: [
      {
        threadKey: `local:${shared}`,
        conversationId: shared,
        title: "Canonical",
        status: "unread",
        selected: false,
        catalogIndex: 7,
      },
      {
        threadKey: temporaryKey,
        title: "Temporary",
        status: "working",
        selected: true,
        catalogIndex: 8,
      },
    ],
  };
  const index = new LocalActivityIndex();
  let merged = index.mergeActiveCatalog(input, 2_000);
  const canonical = () => merged.find((slot) => slot.conversationId === shared);
  const temporary = () => merged.find((slot) => slot.threadKey === temporaryKey);
  assert.equal(canonical()?.status, "unread");
  assert.equal(canonical()?.workStartedAt, 1_800);
  assert.equal(canonical()?.workStartRevision, 7);
  assert.equal(temporary()?.workStartedAt, undefined);
  assert.equal(temporary()?.workStartRevision, undefined);

  input.snapshot.activeCatalog.candidates[1]!.selected = false;
  input.snapshot.activeThreadKey = temporaryKey;
  merged = index.mergeActiveCatalog(input, 2_000);
  assert.equal(canonical()?.status, "unread");
  assert.equal(temporary()?.workStartedAt, undefined);

  delete input.snapshot.activeThreadKey;
  input.snapshot.activeCatalog.candidates[0]!.selected = true;
  merged = index.mergeActiveCatalog(input, 2_000);
  assert.equal(canonical()?.status, "idle");
});

test("local catalog acknowledgement retains the viewed revision and admits a later completion", () => {
  const input = { host, snapshot: structuredClone(snapshot), observedAt: 2_000 };
  const threadId = input.snapshot.slots[1]!.threadKey!;
  input.snapshot.slots.forEach((slot) => {
    slot.selected = false;
    slot.status = "idle";
  });
  input.snapshot.hostSessions = [{ threadId, activityAt: 1_900, status: "complete", completionRevision: 10 }];
  const index = new LocalActivityIndex();
  const status = () =>
    index.mergeActiveCatalog(input, input.observedAt).find((slot) => slot.threadKey === threadId)?.status;
  assert.equal(status(), "complete");
  input.snapshot.activeThreadKey = threadId;
  assert.equal(status(), "idle");
  delete input.snapshot.activeThreadKey;
  assert.equal(status(), "idle");
  input.snapshot.hostSessions[0]!.completionRevision = 20;
  assert.equal(status(), "complete");
  input.snapshot.slots[1]!.status = "awaiting-approval";
  assert.equal(status(), "awaiting-approval");
  input.snapshot.slots[1]!.status = "idle";
  input.observedAt = 1_900 + 5 * 60_000 + 1;
  assert.equal(status(), "idle", "old session completion cannot resurrect a native idle slot");
});

function completionInput() {
  const input = { host, snapshot: structuredClone(snapshot), observedAt: 2_000 };
  input.snapshot.slots.forEach((slot) => {
    slot.selected = false;
    slot.status = "idle";
  });
  input.snapshot.activeCatalog = {
    complete: true,
    candidates: [
      {
        threadKey: "",
        conversationId: "",
        title: "Completion",
        status: "idle",
        selected: false,
        catalogIndex: 0,
      },
    ],
  };
  input.snapshot.hostSessions = [{ threadId: "", activityAt: 1_900, status: "complete", completionRevision: 1 }];
  return input;
}

function completionIdentity(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

function mergeCompletion(
  index: LocalActivityIndex,
  input: ReturnType<typeof completionInput>,
  identity: string,
  selected: boolean,
  revision = 1,
): string | undefined {
  const candidate = input.snapshot.activeCatalog!.candidates[0]!;
  const session = input.snapshot.hostSessions![0]!;
  candidate.threadKey = `local:${identity}`;
  candidate.conversationId = identity;
  candidate.selected = selected;
  session.threadId = identity;
  session.completionRevision = revision;
  return index.mergeActiveCatalog(input, input.observedAt).find((slot) => slot.conversationId === identity)?.status;
}

test("acknowledged completions are bounded and evict the oldest identities", () => {
  const input = completionInput();
  const index = new LocalActivityIndex();
  const total = MAX_ACKNOWLEDGED_COMPLETIONS + 3;
  for (let id = 0; id < total; id++) {
    assert.equal(mergeCompletion(index, input, completionIdentity(id), true), "idle");
  }
  for (let id = 0; id < 3; id++) {
    assert.equal(mergeCompletion(index, input, completionIdentity(id), false), "complete");
  }
  for (let id = 3; id < total; id++) {
    assert.equal(mergeCompletion(index, input, completionIdentity(id), false), "idle");
  }
});

test("touching or updating an acknowledged completion keeps it through eviction", () => {
  const input = completionInput();
  const touched = new LocalActivityIndex();
  const touchedFirst = completionIdentity(0);
  const touchedSecond = completionIdentity(1);
  assert.equal(mergeCompletion(touched, input, touchedFirst, true), "idle");
  assert.equal(mergeCompletion(touched, input, touchedSecond, true), "idle");
  assert.equal(mergeCompletion(touched, input, touchedFirst, false), "idle");
  for (let id = 2; id <= MAX_ACKNOWLEDGED_COMPLETIONS; id++) {
    assert.equal(mergeCompletion(touched, input, completionIdentity(id), true), "idle");
  }
  assert.equal(mergeCompletion(touched, input, touchedFirst, false), "idle");
  assert.equal(mergeCompletion(touched, input, touchedSecond, false), "complete");

  const updated = new LocalActivityIndex();
  const updatedFirst = completionIdentity(0);
  const updatedSecond = completionIdentity(1);
  assert.equal(mergeCompletion(updated, input, updatedFirst, true, 1), "idle");
  assert.equal(mergeCompletion(updated, input, updatedSecond, true, 1), "idle");
  assert.equal(mergeCompletion(updated, input, updatedFirst, true, 2), "idle");
  for (let id = 2; id <= MAX_ACKNOWLEDGED_COMPLETIONS; id++) {
    assert.equal(mergeCompletion(updated, input, completionIdentity(id), true), "idle");
  }
  assert.equal(mergeCompletion(updated, input, updatedFirst, false, 2), "idle");
  assert.equal(mergeCompletion(updated, input, updatedSecond, false, 1), "complete");
});
