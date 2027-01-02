import assert from "node:assert/strict";
import test from "node:test";
import {
  parseActive,
  parsePending,
  parseRootSessions,
  parseSession,
  parseSessionEnvelope,
  sanitizeDisplayTitle,
} from "../src/opencode/session-data.js";

function sessionFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "sess_1",
    time: { created: 1000, updated: 2000 },
    ...overrides,
  };
}

test("parseActive validates shape, IDs, running state, and the 200-session limit", () => {
  assert.deepEqual(parseActive({ data: {} }), []);

  const validIdMin = "a";
  const validIdMax = "A".repeat(256);
  const validIdChars = "Az09._:-session";
  assert.deepEqual(
    parseActive({
      data: {
        [validIdMin]: { type: "running" },
        [validIdMax]: { type: "running" },
        [validIdChars]: { type: "running", extra: "ignored" },
      },
    }),
    [validIdMin, validIdMax, validIdChars],
  );

  const exactLimit = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`s-${i}`, { type: "running" }]));
  assert.equal(parseActive({ data: exactLimit }).length, 200);

  const overLimit = { ...exactLimit, "s-200": { type: "running" } };
  assert.throws(() => parseActive({ data: overLimit }), { message: "active-capacity" });

  for (const invalid of [null, undefined, [], "x", {}, { data: null }, { data: [] }, { data: "x" }]) {
    assert.throws(() => parseActive(invalid), { message: "active-shape" });
  }

  for (const badId of ["", "a".repeat(257), "bad id", "bad/id", "bad\nid"]) {
    assert.throws(() => parseActive({ data: { [badId]: { type: "running" } } }), { message: "active-entry" });
  }

  for (const badState of [null, [], {}, { type: "idle" }, { type: "RUNNING" }, { type: 123 }]) {
    assert.throws(() => parseActive({ data: { "sess-1": badState } }), { message: "active-entry" });
  }
});

test("parsePending validates shape, sessionID entries, and the 200-session limit", () => {
  assert.deepEqual(parsePending({ data: [] }), []);
  assert.deepEqual(parsePending({ data: [{ sessionID: "s1" }, { sessionID: "Az09._:-" }] }), ["s1", "Az09._:-"]);

  const exactLimit = Array.from({ length: 200 }, (_, i) => ({ sessionID: `p-${i}` }));
  assert.equal(parsePending({ data: exactLimit }).length, 200);

  assert.throws(() => parsePending({ data: [...exactLimit, { sessionID: "p-200" }] }), { message: "pending-shape" });

  for (const invalid of [null, undefined, [], "x", {}, { data: null }, { data: {} }, { data: "x" }]) {
    assert.throws(() => parsePending(invalid), { message: "pending-shape" });
  }

  for (const badEntry of [
    null,
    [],
    {},
    { sessionId: "s1" },
    { sessionID: 123 },
    { sessionID: "" },
    { sessionID: "a".repeat(257) },
    { sessionID: "bad/id" },
  ]) {
    assert.throws(() => parsePending({ data: [badEntry] }), { message: "pending-entry" });
  }
});

test("parseRootSessions enforces the 100-root limit, cursor byte bounds, and rejects parentID", () => {
  assert.deepEqual(parseRootSessions({ data: [], cursor: {} }), { sessions: [], complete: true });
  assert.deepEqual(parseRootSessions({ data: [], cursor: { previous: "prev-1" } }), {
    sessions: [],
    complete: true,
  });
  assert.deepEqual(parseRootSessions({ data: [], cursor: { next: "" } }), { sessions: [], complete: false });
  assert.deepEqual(parseRootSessions({ data: [], cursor: { next: "next-1" } }), {
    sessions: [],
    complete: false,
  });

  // Cursor bounds count UTF-8 bytes, not UTF-16 code units.
  assert.equal(parseRootSessions({ data: [], cursor: { next: "a".repeat(4096) } }).complete, false);
  assert.equal(parseRootSessions({ data: [], cursor: { previous: "é".repeat(2048) } }).complete, true);
  assert.throws(() => parseRootSessions({ data: [], cursor: { next: "a".repeat(4097) } }), {
    message: "cursor-shape",
  });
  assert.throws(() => parseRootSessions({ data: [], cursor: { next: "é".repeat(2049) } }), {
    message: "cursor-shape",
  });
  assert.throws(() => parseRootSessions({ data: [], cursor: { previous: "é".repeat(2049) } }), {
    message: "cursor-shape",
  });
  for (const badCursor of [null, 123, {}, []]) {
    assert.throws(() => parseRootSessions({ data: [], cursor: { next: badCursor } }), { message: "cursor-shape" });
    assert.throws(() => parseRootSessions({ data: [], cursor: { previous: badCursor } }), {
      message: "cursor-shape",
    });
  }

  const exactRoots = Array.from({ length: 100 }, (_, i) => sessionFixture({ id: `root-${i}` }));
  const parsed = parseRootSessions({ data: exactRoots, cursor: {} });
  assert.equal(parsed.sessions.length, 100);
  assert.equal(parsed.complete, true);

  assert.throws(() => parseRootSessions({ data: [...exactRoots, sessionFixture({ id: "root-100" })], cursor: {} }), {
    message: "root-shape",
  });

  for (const invalid of [
    null,
    [],
    {},
    { data: {}, cursor: {} },
    { data: [] },
    { data: [], cursor: null },
    { data: [], cursor: [] },
  ]) {
    assert.throws(() => parseRootSessions(invalid), { message: "root-shape" });
  }

  assert.throws(
    () => parseRootSessions({ data: [sessionFixture({ id: "child-1", parentID: "root-1" })], cursor: {} }),
    { message: "non-root" },
  );

  const deduped = parseRootSessions({
    data: [
      sessionFixture({ id: "dup", title: "first", time: { created: 1, updated: 2 } }),
      sessionFixture({ id: "dup", title: "second", time: { created: 1, updated: 3 } }),
    ],
    cursor: {},
  });
  assert.equal(deduped.sessions.length, 1);
  assert.equal(deduped.sessions[0]?.displayTitle, "second");
  assert.equal(deduped.sessions[0]?.time.updated, 3);
});

test("parseSessionEnvelope validates envelope shape, session payload, and expected id", () => {
  const child = parseSessionEnvelope(
    { data: sessionFixture({ id: "child-1", parentID: "root-1", outcome: "succeeded" }) },
    "child-1",
  );
  assert.equal(child.id, "child-1");
  assert.equal(child.parentID, "root-1");
  assert.equal(child.outcome, "succeeded");

  for (const invalid of [null, undefined, [], "x", 42]) {
    assert.throws(() => parseSessionEnvelope(invalid, "child-1"), { message: "session-envelope" });
  }

  assert.throws(() => parseSessionEnvelope({}, "child-1"), { message: "session-shape" });
  assert.throws(() => parseSessionEnvelope({ data: sessionFixture({ id: "other" }) }, "child-1"), {
    message: "session-identity",
  });
});

test("parseSession validates ids, timestamps, and outcomes", () => {
  const minimal = parseSession(sessionFixture());
  assert.deepEqual(minimal, {
    id: "sess_1",
    parentID: undefined,
    displayTitle: undefined,
    startedByT3: false,
    outcome: undefined,
    time: { created: 1000, updated: 2000, idle: undefined, viewed: undefined },
  });

  for (const outcome of ["succeeded", "failed", "interrupted"] as const) {
    const parsed = parseSession(
      sessionFixture({
        parentID: "parent-1",
        title: "Work item",
        outcome,
        time: {
          created: 1,
          updated: Number.MAX_SAFE_INTEGER,
          idle: 10,
          viewed: 20,
        },
      }),
    );
    assert.equal(parsed.outcome, outcome);
    assert.equal(parsed.parentID, "parent-1");
    assert.equal(parsed.displayTitle, "Work item");
    assert.deepEqual(parsed.time, {
      created: 1,
      updated: Number.MAX_SAFE_INTEGER,
      idle: 10,
      viewed: 20,
    });
  }

  for (const invalid of [null, undefined, [], "x", 42]) {
    assert.throws(() => parseSession(invalid), { message: "session-shape" });
  }

  for (const badId of ["", "a".repeat(257), "has space", "bad/id", 123, null]) {
    assert.throws(() => parseSession(sessionFixture({ id: badId })), { message: "session-shape" });
    assert.throws(() => parseSession(sessionFixture({ parentID: badId })), { message: "session-shape" });
  }

  for (const badTime of [null, undefined, [], "x"]) {
    assert.throws(() => parseSession(sessionFixture({ time: badTime })), { message: "session-shape" });
  }

  for (const badTs of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY, "100", null]) {
    assert.throws(() => parseSession(sessionFixture({ time: { created: badTs, updated: 2000 } })), {
      message: "session-shape",
    });
    assert.throws(() => parseSession(sessionFixture({ time: { created: 1000, updated: badTs } })), {
      message: "session-shape",
    });
    assert.throws(() => parseSession(sessionFixture({ time: { created: 1000, updated: 2000, idle: badTs } })), {
      message: "session-shape",
    });
    assert.throws(() => parseSession(sessionFixture({ time: { created: 1000, updated: 2000, viewed: badTs } })), {
      message: "session-shape",
    });
  }

  for (const badOutcome of [null, "", "running", "SUCCEEDED", 123, true]) {
    assert.throws(() => parseSession(sessionFixture({ outcome: badOutcome })), { message: "session-shape" });
  }
});

test("parseSession identifies T3-started sessions via permission and title rules", () => {
  const denyT3 = parseSession(
    sessionFixture({
      permissions: [
        { action: "read", resource: "*", effect: "allow" },
        { action: "t3-code-*", resource: "*", effect: "deny" },
      ],
    }),
  );
  assert.equal(denyT3.startedByT3, true);

  const generatedTitle = parseSession(
    sessionFixture({
      title: "T3 Code generateTitle",
      permissions: [null, "ignored", { action: "*", resource: "*", effect: "ask" }],
    }),
  );
  assert.equal(generatedTitle.startedByT3, true);

  const generatedLong = parseSession(
    sessionFixture({
      title: "T3 Code generateThreadSummary",
      permissions: [{ action: "*", resource: "*", effect: "ask" }],
    }),
  );
  assert.equal(generatedLong.startedByT3, true);

  const negatives = [
    sessionFixture({ permissions: "invalid" }),
    sessionFixture({ permissions: [] }),
    sessionFixture({ permissions: [{ action: "t3-code-*", resource: "other", effect: "deny" }] }),
    sessionFixture({ permissions: [{ action: "t3-code-*", resource: "*", effect: "allow" }] }),
    sessionFixture({ permissions: [{ action: "t3-code-mcp", resource: "*", effect: "deny" }] }),
    sessionFixture({
      title: "T3 Code generateTitle",
      permissions: [
        { action: "*", resource: "*", effect: "ask" },
        { action: "read", resource: "*", effect: "allow" },
      ],
    }),
    sessionFixture({
      title: "T3 Code generateTitle",
      permissions: [{ action: "*", resource: "file", effect: "ask" }],
    }),
    sessionFixture({
      title: "T3 Code generateTitle",
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    }),
    sessionFixture({
      title: "T3 Code generate",
      permissions: [{ action: "*", resource: "*", effect: "ask" }],
    }),
    sessionFixture({
      title: "T3 Code generatetitle",
      permissions: [{ action: "*", resource: "*", effect: "ask" }],
    }),
    sessionFixture({
      title: "T3 Code generateTitle!",
      permissions: [{ action: "*", resource: "*", effect: "ask" }],
    }),
    sessionFixture({
      title: "Prefix T3 Code generateTitle",
      permissions: [{ action: "*", resource: "*", effect: "ask" }],
    }),
    sessionFixture({
      title: "T3 Code generate title",
      permissions: [{ action: "*", resource: "*", effect: "ask" }],
    }),
    sessionFixture({
      permissions: [{ action: "*", resource: "*", effect: "ask" }],
    }),
  ];
  for (const fixture of negatives) {
    assert.equal(parseSession(fixture).startedByT3, false);
  }
});

test("sanitizeDisplayTitle strips C0/C1 and BiDi controls and enforces 120 code points and 256 UTF-8 bytes", () => {
  for (const nonString of [undefined, null, 123, true, {}, []]) {
    assert.equal(sanitizeDisplayTitle(nonString), undefined);
  }

  assert.equal(sanitizeDisplayTitle(""), undefined);
  assert.equal(sanitizeDisplayTitle("   \t\r\n  "), undefined);
  assert.equal(
    sanitizeDisplayTitle("\u0000\u0007\u001f\u007f\u0080\u0085\u009f\u202a\u202b\u202c\u202d\u202e\u2066\u2069"),
    undefined,
  );

  // Every BiDi override/isolate (U+202A-U+202E, U+2066-U+2069) and C0/C1 control becomes a collapsed space.
  assert.equal(
    sanitizeDisplayTitle("  \u202aHello\u0000\u001f\u007fworld\u0080\u009f\u2066!\u2069\u202e  "),
    "Hello world !",
  );
  assert.equal(sanitizeDisplayTitle("a\u202bb\u202cc\u202dd\u2067e\u2068f"), "a b c d e f");

  // 120 ASCII code points preserved; 121 truncated to 120.
  assert.equal(sanitizeDisplayTitle("a".repeat(120)), "a".repeat(120));
  assert.equal(sanitizeDisplayTitle("a".repeat(121)), "a".repeat(120));

  // 2-byte UTF-8 chars hit the 120 code-point ceiling before the 256-byte ceiling (240 bytes).
  assert.equal(sanitizeDisplayTitle("é".repeat(120)), "é".repeat(120));
  assert.equal(sanitizeDisplayTitle("é".repeat(121)), "é".repeat(120));

  // 3-byte UTF-8 chars hit the 256-byte ceiling at 85 chars (255 bytes), without splitting a character.
  const exactThreeByte = `${"中".repeat(85)}a`;
  assert.equal(Buffer.byteLength(exactThreeByte, "utf8"), 256);
  assert.equal(sanitizeDisplayTitle(exactThreeByte), exactThreeByte);
  assert.equal(sanitizeDisplayTitle(`${"中".repeat(85)}é`), "中".repeat(85));
  assert.equal(sanitizeDisplayTitle("中".repeat(86)), "中".repeat(85));

  // 4-byte emoji chars hit the 256-byte ceiling at 64 code points (256 bytes) without splitting surrogates.
  assert.equal(sanitizeDisplayTitle("😀".repeat(60)), "😀".repeat(60));
  assert.equal(sanitizeDisplayTitle("😀".repeat(61)), "😀".repeat(61));
  assert.equal(sanitizeDisplayTitle("😀".repeat(64)), "😀".repeat(64));
  assert.equal(sanitizeDisplayTitle("😀".repeat(65)), "😀".repeat(64));
  assert.equal(sanitizeDisplayTitle(`${"😀".repeat(64)}a`), "😀".repeat(64));
});
