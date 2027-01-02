import assert from "node:assert/strict";
import test from "node:test";
import {
  loopbackAddress,
  parseRegistration,
  parseRemoteRegistration,
  parseSshServers,
  remoteBlock,
} from "../src/opencode/discovery.js";

function jsonBuffer(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), "utf8");
}

function validRegistration(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "managed",
    url: "http://127.0.0.1:4096",
    password: "fixture-password",
    version: "2.0.5",
    pid: 42,
    ...overrides,
  };
}

function pairTranscript(
  status: string,
  pairBody: string,
  pairStatusBody: string,
  options: { lineEnding?: "\n" | "\r\n" } = {},
): string {
  const eol = options.lineEnding ?? "\n";
  return [
    `OPENCODE_SERVICE_STATUS=${status}`,
    "OPENCODE_PAIR_BEGIN",
    pairBody,
    "OPENCODE_PAIR_END",
    "OPENCODE_PAIR_STATUS_BEGIN",
    pairStatusBody,
    "OPENCODE_PAIR_STATUS_END",
    "",
  ].join(eol);
}

test("loopbackAddress accepts local and remote loopback HTTP origins with explicit ports", () => {
  assert.deepEqual(loopbackAddress("http://127.0.0.1:4096"), { host: "127.0.0.1", port: 4096 });
  assert.deepEqual(loopbackAddress("http://127.0.0.1:1/"), { host: "127.0.0.1", port: 1 });
  assert.deepEqual(loopbackAddress("http://127.0.0.1:65535"), { host: "127.0.0.1", port: 65535 });
  assert.deepEqual(loopbackAddress("http://[::1]:4096"), { host: "[::1]", port: 4096 });
  assert.deepEqual(loopbackAddress("http://[0:0:0:0:0:0:0:1]:8080/"), { host: "[::1]", port: 8080 });

  assert.deepEqual(loopbackAddress("http://127.0.0.1:4096", true), { host: "127.0.0.1", port: 4096 });
  assert.deepEqual(loopbackAddress("http://localhost:4096", true), { host: "127.0.0.1", port: 4096 });
  assert.deepEqual(loopbackAddress("http://0.0.0.0:4096", true), { host: "127.0.0.1", port: 4096 });
  assert.deepEqual(loopbackAddress("http://[::]:4096", true), { host: "[::1]", port: 4096 });
  assert.deepEqual(loopbackAddress("http://[::1]:4096", true), { host: "[::1]", port: 4096 });
});

test("loopbackAddress rejects broad hosts locally and rejects non-loopback, credentialed, path-bearing, and invalid origins", () => {
  for (const input of ["http://localhost:4096", "http://0.0.0.0:4096", "http://[::]:4096"]) {
    assert.throws(() => loopbackAddress(input, false), { message: "origin" }, input);
  }

  for (const remote of [false, true]) {
    for (const input of [
      "https://127.0.0.1:4096",
      "ws://127.0.0.1:4096",
      "file:///tmp/opencode",
      "http://user:pass@127.0.0.1:4096",
      "http://user@127.0.0.1:4096",
      "http://:pass@127.0.0.1:4096",
      "http://127.0.0.1:4096/api",
      "http://127.0.0.1:4096/?a=1",
      "http://127.0.0.1:4096/#frag",
      "http://127.0.0.1:4096/api?a=1#frag",
      "http://example.com:4096",
      "http://127.0.0.1.evil.test:4096",
      "http://127.0.0.2:4096",
      "http://192.168.1.10:4096",
      "http://[::ffff:127.0.0.1]:4096",
      "http://127.0.0.1",
      "http://127.0.0.1/",
      "http://127.0.0.1:80",
      "http://[::1]",
    ]) {
      assert.throws(() => loopbackAddress(input, remote), { message: "origin" }, `${remote}:${input}`);
    }

    assert.throws(() => loopbackAddress("http://127.0.0.1:0", remote), { message: "port" }, `${remote}:port0`);
    for (const invalid of [
      "",
      "not a url",
      "http://127.0.0.1:65536",
      "http://127.0.0.1:99999",
      "http://127.0.0.1:-1",
    ]) {
      assert.throws(() => loopbackAddress(invalid, remote), TypeError, `${remote}:${invalid}`);
    }
  }
});

test("parseRegistration accepts valid local and remote payloads and strips unexpected fields", () => {
  const withId = parseRegistration(
    jsonBuffer(validRegistration({ extra: "ignored", cost: 99, url: "http://[::1]:4096" })),
  );
  assert.deepEqual(withId, {
    id: "managed",
    url: "http://[::1]:4096",
    password: "fixture-password",
    version: "2.0.5",
    pid: 42,
  });

  const withoutId = validRegistration();
  delete withoutId.id;
  assert.deepEqual(parseRegistration(jsonBuffer(withoutId)), {
    id: undefined,
    url: "http://127.0.0.1:4096",
    password: "fixture-password",
    version: "2.0.5",
    pid: 42,
  });

  for (const url of ["http://localhost:4096", "http://0.0.0.0:4096", "http://[::]:4096"]) {
    assert.equal(parseRegistration(jsonBuffer(validRegistration({ url })), false), null, url);
    assert.deepEqual(
      parseRegistration(jsonBuffer(validRegistration({ url })), true),
      {
        id: "managed",
        url,
        password: "fixture-password",
        version: "2.0.5",
        pid: 42,
      },
      url,
    );
  }
  assert.deepEqual(parseRegistration(jsonBuffer(validRegistration({ url: "http://[::1]:4096" })), true), {
    id: "managed",
    url: "http://[::1]:4096",
    password: "fixture-password",
    version: "2.0.5",
    pid: 42,
  });
});

test("parseRegistration enforces JSON shape, URL, pid, control-character, and UTF-8 byte boundaries", () => {
  for (const raw of ["", "{", "null", "[]", '"text"', "42", "true"]) {
    assert.equal(parseRegistration(Buffer.from(raw, "utf8")), null, raw);
  }

  for (const field of ["url", "password", "version", "pid"] as const) {
    const missing = validRegistration();
    delete missing[field];
    assert.equal(parseRegistration(jsonBuffer(missing)), null, `missing ${field}`);
  }

  for (const url of [
    "https://127.0.0.1:4096",
    "http://user:pass@127.0.0.1:4096",
    "http://127.0.0.1:4096/api",
    "http://example.com:4096",
    `http://127.0.0.1:4096/${"a".repeat(2048)}`,
  ]) {
    assert.equal(parseRegistration(jsonBuffer(validRegistration({ url }))), null, url);
  }

  assert.equal(parseRegistration(jsonBuffer(validRegistration({ pid: 1 })))?.pid, 1);
  assert.equal(
    parseRegistration(jsonBuffer(validRegistration({ pid: 9_007_199_254_740_991 })))?.pid,
    9_007_199_254_740_991,
  );
  for (const pid of [0, -1, 1.5, "42", null, 9_007_199_254_740_992]) {
    assert.equal(parseRegistration(jsonBuffer(validRegistration({ pid }))), null, `pid=${String(pid)}`);
  }

  // UTF-8 byte limits (256 for id, 1024 for password, 64 for version).
  assert.equal(parseRegistration(jsonBuffer(validRegistration({ id: "é".repeat(128) })))?.id, "é".repeat(128));
  assert.equal(parseRegistration(jsonBuffer(validRegistration({ id: `${"é".repeat(128)}a` }))), null);
  assert.equal(parseRegistration(jsonBuffer(validRegistration({ id: 123 }))), null);
  assert.equal(parseRegistration(jsonBuffer(validRegistration({ id: null }))), null);

  assert.equal(parseRegistration(jsonBuffer(validRegistration({ password: "" }))), null);
  assert.equal(parseRegistration(jsonBuffer(validRegistration({ password: "a" })))?.password, "a");
  assert.equal(
    parseRegistration(jsonBuffer(validRegistration({ password: "é".repeat(512) })))?.password,
    "é".repeat(512),
  );
  assert.equal(parseRegistration(jsonBuffer(validRegistration({ password: `${"é".repeat(512)}a` }))), null);
  assert.equal(parseRegistration(jsonBuffer(validRegistration({ password: "a".repeat(1025) }))), null);

  assert.equal(parseRegistration(jsonBuffer(validRegistration({ version: "" }))), null);
  assert.equal(parseRegistration(jsonBuffer(validRegistration({ version: "é".repeat(32) })))?.version, "é".repeat(32));
  assert.equal(parseRegistration(jsonBuffer(validRegistration({ version: `${"é".repeat(32)}a` }))), null);
  assert.equal(parseRegistration(jsonBuffer(validRegistration({ version: "a".repeat(65) }))), null);

  for (const version of ["2.0\u0000", "2.0\n", "2.0\r", "2.0\t", "2.0\u001f", "2.0\u007f"]) {
    assert.equal(parseRegistration(jsonBuffer(validRegistration({ version }))), null, JSON.stringify(version));
  }
});

test("remoteBlock extracts uniquely delimited blocks with CRLF normalization and UTF-8 byte caps", () => {
  assert.equal(
    remoteBlock("prefix\nOPENCODE_PAIR_BEGIN\nline 1\nline 2\nOPENCODE_PAIR_END\nsuffix", "OPENCODE_PAIR", 64),
    "line 1\nline 2",
  );
  assert.equal(
    remoteBlock("OPENCODE_PAIR_BEGIN\r\nline 1\r\nline 2\r\nOPENCODE_PAIR_END\r\n", "OPENCODE_PAIR", 64),
    "line 1\nline 2",
  );
  // 2 UTF-8 bytes per "é": 4 bytes fits cap 4, overflows cap 3.
  assert.equal(remoteBlock("OPENCODE_PAIR_BEGIN\néé\nOPENCODE_PAIR_END", "OPENCODE_PAIR", 4), "éé");
  assert.equal(remoteBlock("OPENCODE_PAIR_BEGIN\néé\nOPENCODE_PAIR_END", "OPENCODE_PAIR", 3), null);

  for (const [label, output] of [
    ["missing opening marker", "body\nOPENCODE_PAIR_END"],
    ["missing closing marker", "OPENCODE_PAIR_BEGIN\nbody"],
    ["closing before opening", "\nOPENCODE_PAIR_END\nOPENCODE_PAIR_BEGIN\nbody"],
    ["duplicate opening marker", "OPENCODE_PAIR_BEGIN\na\nOPENCODE_PAIR_BEGIN\nb\nOPENCODE_PAIR_END"],
    ["duplicate closing marker", "OPENCODE_PAIR_BEGIN\na\nOPENCODE_PAIR_END\nb\nOPENCODE_PAIR_END"],
    ["duplicate closing marker before opening", "OPENCODE_PAIR_END\nOPENCODE_PAIR_BEGIN\na\nOPENCODE_PAIR_END"],
    ["adjacent markers without separator line", "OPENCODE_PAIR_BEGIN\nOPENCODE_PAIR_END"],
    ["different block name", "OTHER_BEGIN\nsecret\nOTHER_END"],
  ] as const) {
    assert.equal(remoteBlock(output, "OPENCODE_PAIR", 1024), null, label);
  }
});

test("remoteBlock requires whole-line begin and end markers and supports EOF closing", () => {
  assert.equal(remoteBlock("OPENCODE_PAIR_BEGIN\nbody\nOPENCODE_PAIR_END", "OPENCODE_PAIR", 64), "body");
  assert.equal(remoteBlock("OPENCODE_PAIR_BEGIN\nbody\nOPENCODE_PAIR_END\n", "OPENCODE_PAIR", 64), "body");
  assert.equal(remoteBlock("OPENCODE_PAIR_BEGIN\r\nbody\r\nOPENCODE_PAIR_END", "OPENCODE_PAIR", 64), "body");
  assert.equal(remoteBlock("OPENCODE_PAIR_BEGIN\n\nOPENCODE_PAIR_END", "OPENCODE_PAIR", 64), "");

  for (const [label, output] of [
    ["prefixed begin marker", "PREFIX_OPENCODE_PAIR_BEGIN\nbody\nOPENCODE_PAIR_END"],
    ["suffixed begin marker", "OPENCODE_PAIR_BEGIN_SUFFIX\nbody\nOPENCODE_PAIR_END"],
    ["prefixed end marker", "OPENCODE_PAIR_BEGIN\nbody\nPREFIX_OPENCODE_PAIR_END"],
    ["suffixed end marker", "OPENCODE_PAIR_BEGIN\nbody\nOPENCODE_PAIR_END_SUFFIX"],
    ["whitespace-padded markers", " OPENCODE_PAIR_BEGIN\nbody\nOPENCODE_PAIR_END "],
  ] as const) {
    assert.equal(remoteBlock(output, "OPENCODE_PAIR", 64), null, label);
  }

  assert.equal(
    remoteBlock(
      [
        "PREFIX_OPENCODE_PAIR_BEGIN",
        "fake",
        "OPENCODE_PAIR_BEGIN",
        "real body",
        "OPENCODE_PAIR_END",
        "OPENCODE_PAIR_END_SUFFIX",
      ].join("\n"),
      "OPENCODE_PAIR",
      64,
    ),
    "real body",
  );

  const validStatus = JSON.stringify({ version: "2.0.6", pid: 88 });
  assert.equal(
    parseRemoteRegistration(
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "PREFIX_OPENCODE_PAIR_BEGIN",
        "Password spoofed-password",
        "OPENCODE_PAIR_END",
        "OPENCODE_PAIR_STATUS_BEGIN",
        validStatus,
        "OPENCODE_PAIR_STATUS_END",
      ].join("\n"),
    ),
    null,
  );
  assert.equal(
    parseRemoteRegistration(
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_PAIR_BEGIN",
        "Password real-password",
        "OPENCODE_PAIR_END_SUFFIX",
        "OPENCODE_PAIR_STATUS_BEGIN",
        validStatus,
        "OPENCODE_PAIR_STATUS_END",
      ].join("\n"),
    ),
    null,
  );
  assert.deepEqual(
    parseRemoteRegistration(
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "PREFIX_OPENCODE_PAIR_BEGIN",
        "Password spoofed-password",
        "OPENCODE_PAIR_END_SUFFIX",
        "OPENCODE_PAIR_BEGIN",
        "Password real-password",
        "OPENCODE_PAIR_END",
        "OPENCODE_PAIR_STATUS_BEGIN",
        validStatus,
        "OPENCODE_PAIR_STATUS_END",
      ].join("\n"),
    ),
    {
      id: undefined,
      url: "http://127.0.0.1:4096",
      password: "real-password",
      version: "2.0.6",
      pid: 88,
    },
  );
});

test("parseRemoteRegistration rejects duplicate OPENCODE_SERVICE_STATUS lines", () => {
  const validStatus = JSON.stringify({ version: "2.0.6", pid: 88 });
  const registration = JSON.stringify(validRegistration({ url: "http://127.0.0.1:4096", pid: 77 }));

  for (const [label, statusLines] of [
    [
      "two different URLs",
      ["OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096", "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4097"],
    ],
    [
      "identical URL twice",
      ["OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096", "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096"],
    ],
    ["stopped followed by URL", ["OPENCODE_SERVICE_STATUS=stopped", "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096"]],
    ["URL followed by empty", ["OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096", "OPENCODE_SERVICE_STATUS="]],
  ] as const) {
    assert.equal(
      parseRemoteRegistration(
        [...statusLines, "OPENCODE_REGISTRATION_BEGIN", registration, "OPENCODE_REGISTRATION_END"].join("\n"),
      ),
      null,
      `registration:${label}`,
    );
    assert.equal(
      parseRemoteRegistration(
        [
          ...statusLines,
          "OPENCODE_PAIR_BEGIN",
          "Password secret",
          "OPENCODE_PAIR_END",
          "OPENCODE_PAIR_STATUS_BEGIN",
          validStatus,
          "OPENCODE_PAIR_STATUS_END",
        ].join("\n"),
      ),
      null,
      `pair:${label}`,
    );
  }

  assert.deepEqual(
    parseRemoteRegistration(
      [
        "PREFIX_OPENCODE_SERVICE_STATUS=http://127.0.0.1:4099",
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_PAIR_BEGIN",
        "Password secret",
        "OPENCODE_PAIR_END",
        "OPENCODE_PAIR_STATUS_BEGIN",
        validStatus,
        "OPENCODE_PAIR_STATUS_END",
      ].join("\n"),
    ),
    {
      id: undefined,
      url: "http://127.0.0.1:4096",
      password: "secret",
      version: "2.0.6",
      pid: 88,
    },
  );
});

test("parseRemoteRegistration matches status URLs and prefers registration blocks over pair fallback", () => {
  assert.equal(parseRemoteRegistration(""), null);
  assert.equal(parseRemoteRegistration("OPENCODE_SERVICE_STATUS=stopped\n"), null);
  assert.equal(parseRemoteRegistration("OPENCODE_SERVICE_STATUS=\n"), null);
  assert.equal(parseRemoteRegistration("OPENCODE_SERVICE_STATUS=http://example.com:4096\n"), null);

  const matching = validRegistration({ url: "http://0.0.0.0:4096", password: "reg-password", pid: 77 });
  const other = validRegistration({ url: "http://127.0.0.1:4097", password: "other-password", pid: 55 });
  const output = [
    "OPENCODE_SERVICE_STATUS=http://0.0.0.0:4096",
    "OPENCODE_REGISTRATION_BEGIN",
    "{malformed",
    "OPENCODE_REGISTRATION_END",
    "OPENCODE_REGISTRATION_BEGIN",
    JSON.stringify(other),
    "OPENCODE_REGISTRATION_END",
    "OPENCODE_REGISTRATION_BEGIN",
    JSON.stringify(matching),
    "OPENCODE_REGISTRATION_END",
    "OPENCODE_PAIR_BEGIN",
    "Password ignored-pair-password",
    "OPENCODE_PAIR_END",
    "OPENCODE_PAIR_STATUS_BEGIN",
    "not-json",
    "OPENCODE_PAIR_STATUS_END",
    "",
  ].join("\r\n");

  assert.deepEqual(parseRemoteRegistration(output), {
    id: "managed",
    url: "http://0.0.0.0:4096",
    password: "reg-password",
    version: "2.0.5",
    pid: 77,
  });

  const nonMatching = [
    "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
    "OPENCODE_REGISTRATION_BEGIN",
    JSON.stringify(other),
    "OPENCODE_REGISTRATION_END",
  ].join("\n");
  assert.equal(parseRemoteRegistration(nonMatching), null);

  for (const unsafeUrl of ["https://127.0.0.1:4096", "http://user:pass@127.0.0.1:4096", "http://127.0.0.1:4096/api"]) {
    const unsafe = [
      `OPENCODE_SERVICE_STATUS=${unsafeUrl}`,
      "OPENCODE_REGISTRATION_BEGIN",
      JSON.stringify(validRegistration({ url: unsafeUrl })),
      "OPENCODE_REGISTRATION_END",
    ].join("\n");
    assert.equal(parseRemoteRegistration(unsafe), null, unsafeUrl);
  }
});

test("parseRemoteRegistration requires whole-line registration markers and ignores prefixed, suffixed, or padded lines", () => {
  const real = validRegistration({ url: "http://127.0.0.1:4096", password: "real-password", pid: 77 });
  const spoofed = validRegistration({ url: "http://127.0.0.1:4096", password: "spoofed-password", pid: 99 });
  const realJson = JSON.stringify(real);
  const spoofedJson = JSON.stringify(spoofed);
  const validStatus = JSON.stringify({ version: "2.0.6", pid: 88 });

  for (const [label, begin, end] of [
    ["prefixed begin", "PREFIX_OPENCODE_REGISTRATION_BEGIN", "OPENCODE_REGISTRATION_END"],
    ["suffixed begin", "OPENCODE_REGISTRATION_BEGIN_SUFFIX", "OPENCODE_REGISTRATION_END"],
    ["prefixed end", "OPENCODE_REGISTRATION_BEGIN", "PREFIX_OPENCODE_REGISTRATION_END"],
    ["suffixed end", "OPENCODE_REGISTRATION_BEGIN", "OPENCODE_REGISTRATION_END_SUFFIX"],
    ["prefixed begin and suffixed end", "PREFIX_OPENCODE_REGISTRATION_BEGIN", "OPENCODE_REGISTRATION_END_SUFFIX"],
    ["space-padded markers", " OPENCODE_REGISTRATION_BEGIN", "OPENCODE_REGISTRATION_END "],
    ["tab-padded markers", "\tOPENCODE_REGISTRATION_BEGIN", "OPENCODE_REGISTRATION_END\t"],
  ] as const) {
    assert.equal(
      parseRemoteRegistration(["OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096", begin, realJson, end].join("\n")),
      null,
      label,
    );
  }

  assert.deepEqual(
    parseRemoteRegistration(
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "PREFIX_OPENCODE_REGISTRATION_BEGIN",
        spoofedJson,
        "OPENCODE_REGISTRATION_END_SUFFIX",
        " OPENCODE_REGISTRATION_BEGIN",
        spoofedJson,
        "OPENCODE_REGISTRATION_END ",
        "OPENCODE_REGISTRATION_BEGIN",
        realJson,
        "OPENCODE_REGISTRATION_END",
        "OPENCODE_REGISTRATION_BEGIN_SUFFIX",
        "PREFIX_OPENCODE_REGISTRATION_END",
      ].join("\n"),
    ),
    {
      id: "managed",
      url: "http://127.0.0.1:4096",
      password: "real-password",
      version: "2.0.5",
      pid: 77,
    },
  );

  assert.deepEqual(
    parseRemoteRegistration(
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "PREFIX_OPENCODE_REGISTRATION_BEGIN",
        spoofedJson,
        "OPENCODE_REGISTRATION_END_SUFFIX",
        "OPENCODE_PAIR_BEGIN",
        "Password pair-password",
        "OPENCODE_PAIR_END",
        "OPENCODE_PAIR_STATUS_BEGIN",
        validStatus,
        "OPENCODE_PAIR_STATUS_END",
      ].join("\n"),
    ),
    {
      id: undefined,
      url: "http://127.0.0.1:4096",
      password: "pair-password",
      version: "2.0.6",
      pid: 88,
    },
  );
});

test("parseRemoteRegistration fails closed on nested, unclosed, stray, or adjacent registration markers", () => {
  const realJson = JSON.stringify(
    validRegistration({ url: "http://127.0.0.1:4096", password: "real-password", pid: 77 }),
  );
  const pairFallback = [
    "OPENCODE_PAIR_BEGIN",
    "Password fallback-password",
    "OPENCODE_PAIR_END",
    "OPENCODE_PAIR_STATUS_BEGIN",
    JSON.stringify({ version: "2.0.6", pid: 88 }),
    "OPENCODE_PAIR_STATUS_END",
  ];

  const cases: Array<[string, string[]]> = [
    [
      "nested begin swallowing genuine block",
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_REGISTRATION_BEGIN",
        "motd banner",
        "OPENCODE_REGISTRATION_BEGIN",
        realJson,
        "OPENCODE_REGISTRATION_END",
      ],
    ],
    [
      "nested begin with extra end",
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_REGISTRATION_BEGIN",
        "OPENCODE_REGISTRATION_BEGIN",
        realJson,
        "OPENCODE_REGISTRATION_END",
        "OPENCODE_REGISTRATION_END",
      ],
    ],
    [
      "unclosed begin alone",
      ["OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096", "OPENCODE_REGISTRATION_BEGIN", realJson],
    ],
    [
      "unclosed begin after valid block",
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_REGISTRATION_BEGIN",
        realJson,
        "OPENCODE_REGISTRATION_END",
        "OPENCODE_REGISTRATION_BEGIN",
        "trailing garbage",
      ],
    ],
    ["stray end alone", ["OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096", realJson, "OPENCODE_REGISTRATION_END"]],
    [
      "stray end before valid block",
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_REGISTRATION_END",
        "OPENCODE_REGISTRATION_BEGIN",
        realJson,
        "OPENCODE_REGISTRATION_END",
      ],
    ],
    [
      "stray end after valid block",
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_REGISTRATION_BEGIN",
        realJson,
        "OPENCODE_REGISTRATION_END",
        "OPENCODE_REGISTRATION_END",
      ],
    ],
    [
      "adjacent begin and end without separator line",
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_REGISTRATION_BEGIN",
        "OPENCODE_REGISTRATION_END",
        "OPENCODE_REGISTRATION_BEGIN",
        realJson,
        "OPENCODE_REGISTRATION_END",
      ],
    ],
  ];

  for (const [label, lines] of cases) {
    assert.equal(parseRemoteRegistration(lines.join("\n")), null, label);
    assert.equal(parseRemoteRegistration([...lines, ...pairFallback].join("\n")), null, `${label} with pair fallback`);
  }
});

test("parseRemoteRegistration enforces 65536-byte UTF-8 registration block cap and handles CRLF and EOF blocks", () => {
  const base = JSON.stringify(validRegistration({ url: "http://127.0.0.1:4096", pad: "" }));
  const remaining = 65_536 - Buffer.byteLength(base, "utf8");

  const exactAscii = JSON.stringify(validRegistration({ url: "http://127.0.0.1:4096", pad: "x".repeat(remaining) }));
  const oversizedAscii = JSON.stringify(
    validRegistration({ url: "http://127.0.0.1:4096", pad: "x".repeat(remaining + 1) }),
  );
  assert.equal(Buffer.byteLength(exactAscii, "utf8"), 65_536);
  assert.equal(Buffer.byteLength(oversizedAscii, "utf8"), 65_537);

  assert.equal(
    parseRemoteRegistration(
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_REGISTRATION_BEGIN",
        exactAscii,
        "OPENCODE_REGISTRATION_END",
      ].join("\n"),
    )?.pid,
    42,
  );
  assert.equal(
    parseRemoteRegistration(
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_REGISTRATION_BEGIN",
        oversizedAscii,
        "OPENCODE_REGISTRATION_END",
      ].join("\n"),
    ),
    null,
  );

  // Multi-byte UTF-8 characters ("é" = 2 UTF-8 bytes, 1 UTF-16 code unit) verify byte-length enforcement.
  const multiByteCount = Math.floor(remaining / 2);
  const remainder = remaining % 2;
  const exactUtf8 = JSON.stringify(
    validRegistration({
      url: "http://127.0.0.1:4096",
      pad: `${"é".repeat(multiByteCount)}${"a".repeat(remainder)}`,
    }),
  );
  const oversizedUtf8 = JSON.stringify(
    validRegistration({
      url: "http://127.0.0.1:4096",
      pad: `${"é".repeat(multiByteCount)}${"a".repeat(remainder + 1)}`,
    }),
  );
  assert.equal(Buffer.byteLength(exactUtf8, "utf8"), 65_536);
  assert.equal(Buffer.byteLength(oversizedUtf8, "utf8"), 65_537);
  assert.ok(oversizedUtf8.length < 65_536);

  assert.equal(
    parseRemoteRegistration(
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_REGISTRATION_BEGIN",
        exactUtf8,
        "OPENCODE_REGISTRATION_END",
      ].join("\n"),
    )?.pid,
    42,
  );
  assert.equal(
    parseRemoteRegistration(
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_REGISTRATION_BEGIN",
        oversizedUtf8,
        "OPENCODE_REGISTRATION_END",
      ].join("\n"),
    ),
    null,
  );

  // Oversized block is skipped without blocking a subsequent valid registration block;
  // multiple valid blocks work with CRLF and EOF without trailing newline.
  const fallbackValid = validRegistration({ url: "http://127.0.0.1:4096", password: "later-valid", pid: 91 });
  const other = validRegistration({ url: "http://127.0.0.1:4097", password: "other-password", pid: 55 });
  for (const eol of ["\n", "\r\n"] as const) {
    const transcript = [
      "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
      "OPENCODE_REGISTRATION_BEGIN",
      "",
      "OPENCODE_REGISTRATION_END",
      "OPENCODE_REGISTRATION_BEGIN",
      oversizedUtf8,
      "OPENCODE_REGISTRATION_END",
      "OPENCODE_REGISTRATION_BEGIN",
      JSON.stringify(other),
      "OPENCODE_REGISTRATION_END",
      "OPENCODE_REGISTRATION_BEGIN",
      JSON.stringify(fallbackValid),
      "OPENCODE_REGISTRATION_END",
    ].join(eol);
    assert.deepEqual(
      parseRemoteRegistration(transcript),
      {
        id: "managed",
        url: "http://127.0.0.1:4096",
        password: "later-valid",
        version: "2.0.5",
        pid: 91,
      },
      JSON.stringify(eol),
    );
  }
});

test("parseRemoteRegistration validates pair fallback ANSI stripping, password tokens, status JSON, and block limits", () => {
  const validStatus = JSON.stringify({ version: "2.0.6", pid: 88 });
  for (const url of [
    "http://127.0.0.1:4096",
    "http://localhost:4096",
    "http://0.0.0.0:4096",
    "http://[::]:4096",
    "http://[::1]:4096",
  ]) {
    const parsed = parseRemoteRegistration(
      pairTranscript(url, "\u001b[36m  Password  Ab0._~+/=-  \u001b[0m", validStatus, { lineEnding: "\r\n" }),
    );
    assert.deepEqual(
      parsed,
      {
        id: undefined,
        url,
        password: "Ab0._~+/=-",
        version: "2.0.6",
        pid: 88,
      },
      url,
    );
  }

  const maxPassword = "P".repeat(1024);
  assert.equal(
    parseRemoteRegistration(pairTranscript("http://127.0.0.1:4096", `Password ${maxPassword}`, validStatus))?.password,
    maxPassword,
  );
  assert.equal(
    parseRemoteRegistration(pairTranscript("http://127.0.0.1:4096", `Password ${"P".repeat(1025)}`, validStatus)),
    null,
  );

  for (const pairBody of [
    "no password here",
    "Password bad:pass",
    "Password bad!pass",
    "Password first second",
    "Password ",
  ]) {
    assert.equal(
      parseRemoteRegistration(pairTranscript("http://127.0.0.1:4096", pairBody, validStatus)),
      null,
      pairBody,
    );
  }

  // OPENCODE_PAIR cap is 32768 bytes.
  const exactPairPrefix = "Password secret\n";
  const exactPair = `${exactPairPrefix}${"#".repeat(32_768 - exactPairPrefix.length)}`;
  assert.equal(
    parseRemoteRegistration(pairTranscript("http://127.0.0.1:4096", exactPair, validStatus))?.password,
    "secret",
  );
  assert.equal(parseRemoteRegistration(pairTranscript("http://127.0.0.1:4096", `${exactPair}#`, validStatus)), null);

  // OPENCODE_PAIR_STATUS cap is 65536 bytes.
  const statusBase = JSON.stringify({ version: "2.0.6", pid: 88, pad: "" });
  const exactStatus = JSON.stringify({
    version: "2.0.6",
    pid: 88,
    pad: "x".repeat(65_536 - statusBase.length),
  });
  assert.equal(Buffer.byteLength(exactStatus, "utf8"), 65_536);
  assert.equal(
    parseRemoteRegistration(pairTranscript("http://127.0.0.1:4096", "Password secret", exactStatus))?.pid,
    88,
  );
  const oversizedStatus = JSON.stringify({
    version: "2.0.6",
    pid: 88,
    pad: "x".repeat(65_537 - statusBase.length),
  });
  assert.equal(
    parseRemoteRegistration(pairTranscript("http://127.0.0.1:4096", "Password secret", oversizedStatus)),
    null,
  );

  for (const statusBody of [
    "{bad",
    "null",
    "[]",
    JSON.stringify({ pid: 88 }),
    JSON.stringify({ version: "", pid: 88 }),
    JSON.stringify({ version: "a".repeat(65), pid: 88 }),
    JSON.stringify({ version: "2.0\n", pid: 88 }),
    JSON.stringify({ version: "2.0.6", pid: 0 }),
    JSON.stringify({ version: "2.0.6", pid: "88" }),
  ]) {
    assert.equal(
      parseRemoteRegistration(pairTranscript("http://127.0.0.1:4096", "Password secret", statusBody)),
      null,
      statusBody,
    );
  }

  // Missing or duplicate pair blocks fail closed.
  assert.equal(
    parseRemoteRegistration(
      "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096\nOPENCODE_PAIR_BEGIN\nPassword s\nOPENCODE_PAIR_END\n",
    ),
    null,
  );
  assert.equal(
    parseRemoteRegistration(
      `OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096\nOPENCODE_PAIR_STATUS_BEGIN\n${validStatus}\nOPENCODE_PAIR_STATUS_END\n`,
    ),
    null,
  );
  assert.equal(
    parseRemoteRegistration(
      [
        "OPENCODE_SERVICE_STATUS=http://127.0.0.1:4096",
        "OPENCODE_PAIR_BEGIN",
        "Password first",
        "OPENCODE_PAIR_END",
        "OPENCODE_PAIR_BEGIN",
        "Password second",
        "OPENCODE_PAIR_END",
        "OPENCODE_PAIR_STATUS_BEGIN",
        validStatus,
        "OPENCODE_PAIR_STATUS_END",
      ].join("\n"),
    ),
    null,
  );
});

test("parseSshServers returns ordered allowlisted server entries and handles empty settings", () => {
  assert.deepEqual(parseSshServers(jsonBuffer({})), []);
  assert.deepEqual(parseSshServers(jsonBuffer({ "ssh.servers": [] })), []);
  assert.deepEqual(
    parseSshServers(
      jsonBuffer({
        unrelated: true,
        "ssh.servers": [
          { id: "second", target: "beta-host", name: "Beta", extra: "ignored" },
          { id: "first", target: "alpha-host", name: "Alpha" },
        ],
      }),
    ),
    [
      { id: "second", target: "beta-host", name: "Beta" },
      { id: "first", target: "alpha-host", name: "Alpha" },
    ],
  );

  const sixteen = Array.from({ length: 16 }, (_, index) => ({
    id: `srv-${index}`,
    target: `host-${index}`,
    name: `Host ${index}`,
  }));
  assert.deepEqual(parseSshServers(jsonBuffer({ "ssh.servers": sixteen })), sixteen);
});

test("parseSshServers rejects malformed settings, excess server counts, invalid entries, and oversized UTF-8 fields", () => {
  assert.throws(() => parseSshServers(Buffer.from("{bad", "utf8")), SyntaxError);

  for (const raw of [null, [], "text", 42, true]) {
    assert.throws(() => parseSshServers(jsonBuffer(raw)), { message: "settings-shape" }, JSON.stringify(raw));
  }

  const seventeen = Array.from({ length: 17 }, (_, index) => ({
    id: `srv-${index}`,
    target: `host-${index}`,
    name: `Host ${index}`,
  }));
  for (const servers of [null, {}, "host", 42, seventeen]) {
    assert.throws(() => parseSshServers(jsonBuffer({ "ssh.servers": servers })), { message: "ssh-shape" });
  }

  for (const entry of [
    null,
    [],
    "host",
    { target: "h", name: "n" },
    { id: "i", name: "n" },
    { id: "i", target: "h" },
    { id: 1, target: "h", name: "n" },
    { id: "i", target: 1, name: "n" },
    { id: "i", target: "h", name: 1 },
    { id: "", target: "h", name: "n" },
    { id: "i", target: "", name: "n" },
    { id: `${"é".repeat(128)}a`, target: "h", name: "n" },
    { id: "i", target: `${"é".repeat(1024)}a`, name: "n" },
    { id: "i", target: "h", name: `${"é".repeat(128)}a` },
  ]) {
    assert.throws(
      () => parseSshServers(jsonBuffer({ "ssh.servers": [entry] })),
      { message: "ssh-entry" },
      JSON.stringify(entry),
    );
  }

  // Exact UTF-8 byte limits succeed (256 for id/name, 2048 for target).
  const boundary = { id: "é".repeat(128), target: "é".repeat(1024), name: "é".repeat(128) };
  assert.deepEqual(parseSshServers(jsonBuffer({ "ssh.servers": [boundary] })), [boundary]);
});
