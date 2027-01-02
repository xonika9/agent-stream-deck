import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fsp, {
  access,
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { writeT3Config } from "../scripts/t3-config-file.mjs";
import { readLocalRuntime, readPrivateConfigRaw } from "../scripts/t3-validation.mjs";

const connector = new URL("../scripts/connect-t3.mjs", import.meta.url);

async function awaitAllSettled(tasks: readonly Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function killAndWait(child: ReturnType<typeof spawn> | undefined, signal?: NodeJS.Signals): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill(signal);
  await once(child, "exit", { signal: AbortSignal.timeout(2_000) }).catch(() => {});
}

test("T3 connector requests only read access, saves a protected token, and never prints credentials", {
  skip: process.platform !== "darwin",
}, async () => {
  const remote = { host: "fixture-host", environmentId: "fixture-environment", token: "remote-fixture" };
  const preserved = { future: { nested: { enabled: true } }, sibling: "keep" };
  const longCredential = "c".repeat(8192);
  // The wrapper ceiling counts stdin bytes, not characters: this input is under 16 KiB characters
  // but over 16 KiB UTF-8 bytes.
  const byteHeavy = JSON.stringify({ credential: "pairing-fixture", padding: "😀".repeat(6_000) });
  assert.ok(byteHeavy.length < 16_384 && Buffer.byteLength(byteHeavy) > 16_384);
  // A credential over the 8,192-character grammar is rejected even when the wrapper fits under 16 KiB.
  const overlongCredential = "g".repeat(9000);
  const overlongInput = JSON.stringify({ credential: overlongCredential });
  assert.ok(Buffer.byteLength(overlongInput) < 16_384);
  const oversizedSecret = `private-oversized-${"z".repeat(17_000)}`;

  const scenarios = [
    {
      name: "valid pairing",
      input: JSON.stringify({ credential: "pairing-fixture" }),
      seedExisting: false,
      expectedCode: 0,
      expectedTokens: ["pairing-fixture"],
      checkOutput: (output: string) => {
        assert.match(output, /T3 Code connected/u);
        assert.doesNotMatch(output, /pairing-fixture|access-fixture/u);
      },
      checkAgentDeckAbsent: true,
    },
    {
      name: "malformed JSON",
      input: '{"credential":"private-malformed-fixture"',
      seedExisting: true,
      expectedCode: 1,
      expectedTokens: [] as string[],
      checkOutput: (output: string) => {
        assert.doesNotMatch(output, /private-malformed-fixture/u);
      },
      checkAgentDeckAbsent: false,
    },
    {
      name: "max-length credential",
      input: JSON.stringify({ credential: longCredential }),
      seedExisting: true,
      expectedCode: 0,
      expectedTokens: [longCredential],
      checkOutput: (output: string) => {
        assert.match(output, /T3 Code connected/u);
        assert.equal(output.includes(longCredential), false);
      },
      checkAgentDeckAbsent: false,
    },
    {
      name: "byte-heavy stdin",
      input: byteHeavy,
      seedExisting: true,
      expectedCode: 1,
      expectedTokens: [] as string[],
      checkOutput: (output: string) => {
        assert.equal(output.includes("pairing-fixture"), false);
      },
      checkAgentDeckAbsent: false,
    },
    {
      name: "overlong credential",
      input: overlongInput,
      seedExisting: true,
      expectedCode: 1,
      expectedTokens: [] as string[],
      checkOutput: (output: string) => {
        assert.equal(output.includes(overlongCredential), false);
      },
      checkAgentDeckAbsent: false,
    },
    {
      name: "oversized stdin",
      input: JSON.stringify({ credential: oversizedSecret }),
      seedExisting: true,
      expectedCode: 1,
      expectedTokens: [] as string[],
      checkOutput: (output: string) => {
        assert.equal(output.includes("private-oversized"), false);
        assert.doesNotMatch(output, /zzzz/u);
      },
      checkAgentDeckAbsent: false,
    },
  ] as const;

  await awaitAllSettled(
    scenarios.map(async (scenario) => {
      const home = await mkdtemp(join(tmpdir(), "deck-t3-connect-"));
      const subjectTokens: string[] = [];
      let server: Server | undefined;
      let child: ReturnType<typeof spawn> | undefined;
      try {
        server = createServer(async (request, response) => {
          if (request.url === "/oauth/token") {
            let body = "";
            for await (const chunk of request) body += chunk;
            const params = new URLSearchParams(body);
            assert.equal(params.get("scope"), "orchestration:read");
            subjectTokens.push(params.get("subject_token") ?? "");
            assert.equal(params.get("client_label"), "AgentDeck");
            response.setHeader("content-type", "application/json");
            response.end(
              JSON.stringify({ token_type: "Bearer", scope: "orchestration:read", access_token: "access-fixture" }),
            );
          } else {
            const shell = new URL(request.url ?? "", "http://127.0.0.1");
            assert.equal(shell.pathname, "/api/orchestration/shell");
            assert.equal(shell.searchParams.get("omitIdleSubagents"), "1");
            assert.equal(shell.searchParams.get("omitOlderSettled"), "1");
            assert.equal(request.headers.authorization, "Bearer access-fixture");
            assert.equal(request.headers["x-t3-orchestration-protocol"], "2");
            response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
          }
        });
        await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const origin = `http://127.0.0.1:${address.port}`;

        await mkdir(join(home, ".t3", "userdata"), { recursive: true });
        await writeFile(
          join(home, ".t3", "userdata", "server-runtime.json"),
          JSON.stringify({ version: 1, origin, pid: process.pid }),
        );
        const legacyPrivateRoot = join(home, "Library", "Application Support", "CodexDeck");
        await mkdir(legacyPrivateRoot, { recursive: true });
        const configPath = join(legacyPrivateRoot, "t3code.json");
        const expectedObject = {
          origin,
          token: "access-fixture",
          sshConnections: [remote],
          ...preserved,
        };
        const expectedRaw = `${JSON.stringify(expectedObject)}\n`;
        const initialRaw = scenario.seedExisting
          ? expectedRaw
          : JSON.stringify({ sshConnections: [remote], ...preserved });
        await writeFile(configPath, initialRaw, { mode: 0o600 });

        const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
          const spawned = spawn(process.execPath, [connector.pathname], {
            env: { ...process.env, HOME: home },
            stdio: "pipe",
          });
          child = spawned;
          let output = "";
          spawned.stdout.on("data", (chunk) => {
            output += chunk;
          });
          spawned.stderr.on("data", (chunk) => {
            output += chunk;
          });
          spawned.on("error", reject);
          spawned.on("close", (code) => resolve({ code, output }));
          spawned.stdin.end(scenario.input);
        });

        assert.equal(result.code, scenario.expectedCode, `${scenario.name}: ${result.output}`);
        scenario.checkOutput(result.output);
        const contents = await readFile(configPath, "utf8");
        if (scenario.seedExisting) {
          assert.equal(contents, expectedRaw, scenario.name);
        } else {
          assert.deepEqual(JSON.parse(contents), expectedObject, scenario.name);
        }
        assert.equal((await stat(configPath)).mode & 0o777, 0o600, scenario.name);
        if (scenario.checkAgentDeckAbsent) {
          await assert.rejects(stat(join(home, "Library", "Application Support", "AgentDeck")), { code: "ENOENT" });
        }
        assert.deepEqual(subjectTokens, scenario.expectedTokens, scenario.name);
      } finally {
        await killAndWait(child);
        if (server) await closeServer(server);
        await rm(home, { recursive: true, force: true });
      }
    }),
  );
});

test("T3 connector accepts a pre-issued read-only bearer session and rejects broader scopes", {
  skip: process.platform !== "darwin",
}, async () => {
  const issued = {
    sessionId: "fixture-session-id",
    token: "session-fixture",
    method: "bearer-access-token",
    scopes: ["orchestration:read"],
    expiresAt: "2036-12-05T08:41:20.750Z",
  };
  const scenarios = [
    {
      name: "valid read-only session",
      serverScopes: ["orchestration:read"],
      input: JSON.stringify(issued),
      seedExisting: false,
      expectedCode: 0,
      checkOutput: (output: string) => {
        assert.match(output, /T3 Code connected/u);
        assert.doesNotMatch(output, /session-fixture/u);
      },
    },
    {
      // Reject broader scopes in stdin JSON before contacting the server.
      name: "broader stdin scopes",
      serverScopes: ["orchestration:read"],
      input: JSON.stringify({
        ...issued,
        token: "broad-stdin-token",
        scopes: ["orchestration:read", "orchestration:operate"],
      }),
      seedExisting: true,
      expectedCode: 1,
      checkOutput: (output: string) => {
        assert.doesNotMatch(output, /broad-stdin-token/u);
      },
    },
    {
      // Reject a token when the live server reports broader scopes than stdin claimed.
      name: "broader server scopes",
      serverScopes: ["orchestration:read", "settings:write"],
      input: JSON.stringify(issued),
      seedExisting: true,
      expectedCode: 1,
      checkOutput: (output: string) => {
        assert.doesNotMatch(output, /session-fixture/u);
      },
    },
  ] as const;

  await awaitAllSettled(
    scenarios.map(async (scenario) => {
      const home = await mkdtemp(join(tmpdir(), "deck-t3-session-"));
      let server: Server | undefined;
      let child: ReturnType<typeof spawn> | undefined;
      try {
        server = createServer((request, response) => {
          response.setHeader("content-type", "application/json");
          if (request.url === "/api/auth/session") {
            assert.equal(request.headers.authorization, "Bearer session-fixture");
            response.end(
              JSON.stringify({
                authenticated: true,
                sessionMethod: "bearer-access-token",
                scopes: scenario.serverScopes,
                expiresAt: "2036-12-05T08:41:20.750Z",
              }),
            );
          } else {
            const shell = new URL(request.url ?? "", "http://127.0.0.1");
            assert.equal(shell.pathname, "/api/orchestration/shell");
            assert.equal(shell.searchParams.get("omitIdleSubagents"), "1");
            assert.equal(shell.searchParams.get("omitOlderSettled"), "1");
            assert.equal(request.headers.authorization, "Bearer session-fixture");
            assert.equal(request.headers["x-t3-orchestration-protocol"], "2");
            response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
          }
        });
        await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const origin = `http://127.0.0.1:${address.port}`;

        await mkdir(join(home, ".t3", "userdata"), { recursive: true });
        await writeFile(
          join(home, ".t3", "userdata", "server-runtime.json"),
          JSON.stringify({ version: 1, origin, pid: process.pid }),
        );
        const configPath = join(home, "Library", "Application Support", "AgentDeck", "t3code.json");
        const saved = JSON.stringify({ origin, token: "session-fixture" });
        if (scenario.seedExisting) {
          await mkdir(join(home, "Library", "Application Support", "AgentDeck"), { recursive: true });
          await writeFile(configPath, saved, { mode: 0o600 });
        }

        const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
          const spawned = spawn(process.execPath, [connector.pathname], {
            env: { ...process.env, HOME: home },
            stdio: "pipe",
          });
          child = spawned;
          let output = "";
          spawned.stdout.on("data", (chunk) => {
            output += chunk;
          });
          spawned.stderr.on("data", (chunk) => {
            output += chunk;
          });
          spawned.on("error", reject);
          spawned.on("close", (code) => resolve({ code, output }));
          spawned.stdin.end(scenario.input);
        });

        assert.equal(result.code, scenario.expectedCode, `${scenario.name}: ${result.output}`);
        scenario.checkOutput(result.output);
        if (scenario.seedExisting) {
          assert.equal(await readFile(configPath, "utf8"), saved, scenario.name);
        } else {
          assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), { origin, token: "session-fixture" });
          assert.equal((await stat(configPath)).mode & 0o777, 0o600, scenario.name);
        }
      } finally {
        await killAndWait(child);
        if (server) await closeServer(server);
        await rm(home, { recursive: true, force: true });
      }
    }),
  );
});

test("T3 connector rejects non-object configuration roots without rewriting or logging them", {
  skip: process.platform !== "darwin",
}, async () => {
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/oauth/token") {
      let body = "";
      for await (const chunk of request) body += chunk;
      assert.equal(new URLSearchParams(body).get("scope"), "orchestration:read");
      response.end(
        JSON.stringify({ token_type: "Bearer", scope: "orchestration:read", access_token: "access-fixture" }),
      );
    } else {
      response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const roots = ["null", '[{"marker":"private-root-fixture"}]', '"private-root-fixture"'] as const;

    await awaitAllSettled(
      roots.map(async (original) => {
        const home = await mkdtemp(join(tmpdir(), "deck-t3-roots-"));
        let child: ReturnType<typeof spawn> | undefined;
        try {
          await mkdir(join(home, ".t3", "userdata"), { recursive: true });
          await writeFile(
            join(home, ".t3", "userdata", "server-runtime.json"),
            JSON.stringify({ version: 1, origin, pid: process.pid }),
          );
          const root = join(home, "Library", "Application Support", "AgentDeck");
          await mkdir(root, { recursive: true });
          const configPath = join(root, "t3code.json");
          await writeFile(configPath, original, { mode: 0o600 });

          const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
            const spawned = spawn(process.execPath, [connector.pathname], {
              env: { ...process.env, HOME: home },
              stdio: "pipe",
            });
            child = spawned;
            let output = "";
            spawned.stdout.on("data", (chunk) => {
              output += chunk;
            });
            spawned.stderr.on("data", (chunk) => {
              output += chunk;
            });
            spawned.on("error", reject);
            spawned.on("close", (code) => resolve({ code, output }));
            spawned.stdin.end(JSON.stringify({ credential: "pairing-fixture" }));
          });

          assert.equal(result.code, 1, `${original}: ${result.output}`);
          assert.doesNotMatch(result.output, /private-root-fixture/u);
          assert.equal(await readFile(configPath, "utf8"), original);
          assert.equal((await stat(configPath)).mode & 0o777, 0o600);
        } finally {
          await killAndWait(child);
          await rm(home, { recursive: true, force: true });
        }
      }),
    );
  } finally {
    await closeServer(server);
  }
});

test("T3 connector rejects unsafe runtime files and invalid PIDs before probing or HTTP", {
  skip: process.platform !== "darwin",
  timeout: 15_000,
}, async () => {
  const preloadDir = await mkdtemp(join(tmpdir(), "deck-t3-runtime-preload-"));
  const preloadPath = join(preloadDir, "preload.mjs");
  const realUid = process.getuid!();
  const input = JSON.stringify({ credential: "pairing-fixture" });
  try {
    await writeFile(
      preloadPath,
      `import { appendFileSync } from "node:fs";
const marker = process.env.T3_PROBE_MARKER;
const realKill = process.kill.bind(process);
process.kill = (pid, signal) => {
  appendFileSync(marker, JSON.stringify([pid, signal]) + "\\n");
  return realKill(pid, signal);
};
if (process.env.T3_FAKE_UID) process.getuid = () => Number(process.env.T3_FAKE_UID);
`,
    );

    const scenarios: readonly {
      name: string;
      valid?: boolean;
      fakeUid?: number;
      setup: (home: string, runtimePath: string, origin: string) => Promise<void>;
    }[] = [
      {
        name: "symlink",
        setup: async (home, runtimePath, origin) => {
          const symlinkTarget = join(home, "target-runtime.json");
          await writeFile(symlinkTarget, JSON.stringify({ version: 1, origin, pid: process.pid }));
          await symlink(symlinkTarget, runtimePath);
        },
      },
      {
        name: "oversized",
        setup: async (_home, runtimePath, origin) => {
          await writeFile(
            runtimePath,
            JSON.stringify({ version: 1, origin, pid: process.pid, pad: "x".repeat(20_000) }),
          );
        },
      },
      {
        name: "directory",
        setup: async (_home, runtimePath) => {
          await mkdir(runtimePath);
        },
      },
      {
        name: "fifo",
        setup: async (_home, runtimePath) => {
          execFileSync("/usr/bin/mkfifo", [runtimePath]);
        },
      },
      {
        name: "foreign-uid",
        fakeUid: realUid === 0 ? 1 : realUid + 1,
        setup: async (_home, runtimePath, origin) => {
          await writeFile(runtimePath, JSON.stringify({ version: 1, origin, pid: process.pid }));
        },
      },
      ...([0, -1, true, "123", 1.5, 2_147_483_648] as const).map((pid) => ({
        name: `invalid-pid-${String(pid)}`,
        setup: async (_home: string, runtimePath: string, origin: string) => {
          await writeFile(runtimePath, JSON.stringify({ version: 1, origin, pid }));
        },
      })),
      {
        name: "valid",
        valid: true,
        setup: async (_home, runtimePath, origin) => {
          await writeFile(runtimePath, JSON.stringify({ version: 1, origin, pid: process.pid }));
        },
      },
    ];

    await awaitAllSettled(
      scenarios.map(async (scenario) => {
        const home = await mkdtemp(join(tmpdir(), "deck-t3-runtime-connect-"));
        let server: Server | undefined;
        let child: ReturnType<typeof spawn> | undefined;
        try {
          const runtimeRoot = join(home, ".t3", "userdata");
          await mkdir(runtimeRoot, { recursive: true });
          const runtimePath = join(runtimeRoot, "server-runtime.json");
          const markerPath = join(home, "probe.log");

          let requests = 0;
          server = createServer(async (request, response) => {
            requests++;
            if (request.url === "/oauth/token") {
              await request.toArray();
              response.setHeader("content-type", "application/json");
              response.end(
                JSON.stringify({ token_type: "Bearer", scope: "orchestration:read", access_token: "access-fixture" }),
              );
            } else {
              assert.equal(request.url, "/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1");
              response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
            }
          });
          await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          assert.ok(address && typeof address !== "string");
          const origin = `http://127.0.0.1:${address.port}`;

          await scenario.setup(home, runtimePath, origin);

          const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
            const env: NodeJS.ProcessEnv = {
              ...process.env,
              HOME: home,
              T3_PROBE_MARKER: markerPath,
            };
            if (scenario.fakeUid !== undefined) env.T3_FAKE_UID = String(scenario.fakeUid);
            const spawned = spawn(process.execPath, ["--import", pathToFileURL(preloadPath).href, connector.pathname], {
              env,
              stdio: "pipe",
            });
            child = spawned;
            let output = "";
            spawned.stdout.on("data", (chunk) => {
              output += chunk;
            });
            spawned.stderr.on("data", (chunk) => {
              output += chunk;
            });
            spawned.on("error", reject);
            spawned.on("close", (code) => resolve({ code, output }));
            spawned.stdin.end(input);
          });

          const rawProbes = await readFile(markerPath, "utf8").catch(() => "");
          const probes = rawProbes
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as [unknown, unknown]);

          if (scenario.valid) {
            assert.equal(result.code, 0, `${scenario.name}: ${result.output}`);
            assert.match(result.output, /T3 Code connected/u, scenario.name);
            assert.deepEqual(probes, [[process.pid, 0]], scenario.name);
            assert.equal(requests, 2, scenario.name);
            assert.doesNotMatch(result.output, /pairing-fixture|access-fixture/u, scenario.name);
          } else {
            assert.equal(result.code, 1, `${scenario.name}: ${result.output}`);
            assert.deepEqual(probes, [], scenario.name);
            assert.equal(requests, 0, scenario.name);
            assert.doesNotMatch(result.output, /pairing-fixture|access-fixture/u, scenario.name);
          }
        } finally {
          await killAndWait(child);
          if (server) await closeServer(server);
          await rm(home, { recursive: true, force: true });
        }
      }),
    );
  } finally {
    await rm(preloadDir, { recursive: true, force: true });
  }
});

test("T3 connector refuses unprotected, oversized, or unwritable configuration and keeps the original", {
  skip: process.platform !== "darwin",
  timeout: 30_000,
}, async () => {
  const preloadDir = await mkdtemp(join(tmpdir(), "deck-t3-config-preload-"));
  const preloadPath = join(preloadDir, "preload.mjs");
  const original = JSON.stringify({ sibling: "private-config-fixture" });
  // Within the read limit alone, over the write limit once the origin and token are merged in.
  const nearLimit = JSON.stringify({ sibling: "x".repeat(16_350) });
  assert.ok(Buffer.byteLength(nearLimit) <= 16_384);
  try {
    // The foreign owner applies only to the first ownership check after t3code.json is opened,
    // so the runtime file and the connector lock keep their real owner.
    await writeFile(
      preloadPath,
      `import { appendFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const fault = process.env.T3_CONFIG_FAULT;
const hit = () => appendFileSync(process.env.T3_FAULT_MARKER, fault + "\\n");
const { open, rename } = fsp;
const getuid = process.getuid.bind(process);
let foreign = false;
fsp.open = async (path, ...rest) => {
  const file = await open(path, ...rest);
  if (fault === "uid" && String(path).endsWith("/t3code.json")) foreign = true;
  return file;
};
process.getuid = () => {
  if (!foreign) return getuid();
  foreign = false;
  hit();
  return getuid() + 1;
};
fsp.rename = async (from, to) => {
  if (fault === "rename" && String(to).endsWith("/t3code.json")) {
    hit();
    throw Object.assign(new Error("fixture EIO"), { code: "EIO" });
  }
  return rename(from, to);
};
syncBuiltinESMExports();
`,
    );

    const scenarios: readonly {
      name: string;
      fault?: string;
      accepted?: boolean;
      expected: string;
      setup: (home: string, configPath: string) => Promise<void>;
      afterCheck?: (configPath: string, markerPath: string) => Promise<void>;
    }[] = [
      {
        name: "group- and world-readable",
        expected: original,
        setup: async (_home, configPath) => {
          await writeFile(configPath, original);
          await chmod(configPath, 0o644);
        },
        afterCheck: async (configPath) => {
          assert.equal((await stat(configPath)).mode & 0o777, 0o644);
        },
      },
      {
        name: "symlinked",
        expected: original,
        setup: async (home, configPath) => {
          const target = join(home, "linked-config.json");
          await writeFile(target, original, { mode: 0o600 });
          await symlink(target, configPath);
        },
      },
      {
        name: "hardlinked",
        expected: original,
        setup: async (home, configPath) => {
          const target = join(home, "linked-config.json");
          await writeFile(target, original, { mode: 0o600 });
          await chmod(target, 0o600);
          await link(target, configPath);
        },
      },
      {
        name: "foreign owner",
        fault: "uid",
        expected: original,
        setup: async (_home, configPath) => {
          await writeFile(configPath, original, { mode: 0o600 });
        },
        afterCheck: async (_configPath, markerPath) => {
          assert.equal(await readFile(markerPath, "utf8"), "uid\n", "uid fault must be reached");
        },
      },
      {
        name: "failed rename",
        fault: "rename",
        expected: original,
        setup: async (_home, configPath) => {
          await writeFile(configPath, original, { mode: 0o600 });
        },
        afterCheck: async (_configPath, markerPath) => {
          assert.equal(await readFile(markerPath, "utf8"), "rename\n", "rename fault must be reached");
        },
      },
      {
        name: "oversized after merge",
        expected: nearLimit,
        setup: async (_home, configPath) => {
          await writeFile(configPath, nearLimit, { mode: 0o600 });
        },
      },
      {
        name: "accepted",
        accepted: true,
        expected: original,
        setup: async (_home, configPath) => {
          await writeFile(configPath, original, { mode: 0o600 });
        },
      },
    ];

    await awaitAllSettled(
      scenarios.map(async (scenario) => {
        const home = await mkdtemp(join(tmpdir(), "deck-t3-config-guards-"));
        let server: Server | undefined;
        let child: ReturnType<typeof spawn> | undefined;
        try {
          let shellRequests = 0;
          server = createServer(async (request, response) => {
            await request.toArray();
            response.setHeader("content-type", "application/json");
            if (request.url === "/oauth/token") {
              response.end(
                JSON.stringify({ token_type: "Bearer", scope: "orchestration:read", access_token: "access-fixture" }),
              );
            } else {
              shellRequests++;
              response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
            }
          });
          await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          assert.ok(address && typeof address !== "string");
          const origin = `http://127.0.0.1:${address.port}`;
          const markerPath = join(home, "faults.log");

          await mkdir(join(home, ".t3", "userdata"), { recursive: true });
          await writeFile(
            join(home, ".t3", "userdata", "server-runtime.json"),
            JSON.stringify({ version: 1, origin, pid: process.pid }),
          );
          const root = join(home, "Library", "Application Support", "AgentDeck");
          await mkdir(root, { recursive: true });
          const configPath = join(root, "t3code.json");
          await scenario.setup(home, configPath);

          const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
            const spawned = spawn(process.execPath, ["--import", pathToFileURL(preloadPath).href, connector.pathname], {
              env: { ...process.env, HOME: home, T3_CONFIG_FAULT: scenario.fault ?? "", T3_FAULT_MARKER: markerPath },
              stdio: "pipe",
            });
            child = spawned;
            let output = "";
            spawned.stdout.on("data", (chunk) => {
              output += chunk;
            });
            spawned.stderr.on("data", (chunk) => {
              output += chunk;
            });
            spawned.on("error", reject);
            spawned.on("close", (code) => resolve({ code, output }));
            spawned.stdin.end(JSON.stringify({ credential: "pairing-fixture" }));
          });

          if (scenario.accepted) {
            assert.equal(result.code, 0, result.output);
          } else {
            assert.equal(result.code, 1, `${scenario.name}: ${result.output}`);
            assert.equal(shellRequests, 1, `${scenario.name} must fail at the configuration, not before it`);
            assert.doesNotMatch(result.output, /private-config-fixture|access-fixture|pairing-fixture/u);
            assert.equal(await readFile(configPath, "utf8"), scenario.expected, scenario.name);
            assert.deepEqual(
              (await readdir(root)).sort(),
              ["t3code-connect.lock", "t3code.json"],
              `${scenario.name} must leave no temporary file`,
            );
            await scenario.afterCheck?.(configPath, markerPath);
          }
        } finally {
          await killAndWait(child);
          if (server) await closeServer(server);
          await rm(home, { recursive: true, force: true });
        }
      }),
    );
  } finally {
    await rm(preloadDir, { recursive: true, force: true });
  }
});

test("T3 connector does not hold the configuration lock while reading stdin or validating HTTP", {
  skip: process.platform !== "darwin",
  timeout: 20_000,
}, async () => {
  const waitForFile = async (path: string) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        await access(path);
        return;
      } catch {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  };
  const startServer = async (holdUrl?: string) => {
    let tokenArrived: (() => void) | undefined;
    const arrived = new Promise<void>((resolve) => {
      tokenArrived = resolve;
    });
    let releaseToken: (() => void) | undefined;
    const release = new Promise<void>((resolve) => {
      releaseToken = resolve;
    });
    const server = createServer(async (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/oauth/token") {
        await request.toArray();
        if (holdUrl === "/oauth/token") {
          tokenArrived?.();
          await release;
        }
        response.end(
          JSON.stringify({ token_type: "Bearer", scope: "orchestration:read", access_token: "access-fixture" }),
        );
      } else if (request.url === "/api/auth/session") {
        if (holdUrl === "/api/auth/session") {
          tokenArrived?.();
          await release;
        }
        response.end(
          JSON.stringify({
            authenticated: true,
            sessionMethod: "bearer-access-token",
            scopes: ["orchestration:read"],
            expiresAt: "2036-12-05T08:41:20.750Z",
          }),
        );
      } else {
        if (holdUrl === request.url) {
          tokenArrived?.();
          await release;
        }
        response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return {
      origin: `http://127.0.0.1:${address.port}`,
      arrived,
      release: () => releaseToken?.(),
      close: () => closeServer(server),
    };
  };
  const runWithRuntime = async (
    home: string,
    origin: string,
    options: { preload?: string; env?: NodeJS.ProcessEnv } = {},
  ) => {
    await mkdir(join(home, ".t3", "userdata"), { recursive: true });
    await writeFile(
      join(home, ".t3", "userdata", "server-runtime.json"),
      JSON.stringify({ version: 1, origin, pid: process.pid }),
    );
    const args = options.preload
      ? ["--import", pathToFileURL(options.preload).href, connector.pathname]
      : [connector.pathname];
    const child = spawn(process.execPath, args, {
      env: { ...process.env, HOME: home, ...options.env },
      stdio: "pipe",
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    const done = new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
    });
    return { child, done, output: () => output };
  };

  const runStdinScenario = async () => {
    const stdinHome = await mkdtemp(join(tmpdir(), "deck-t3-connect-stdin-lock-"));
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let stdinChild: ReturnType<typeof spawn> | undefined;
    try {
      server = await startServer();
      const preload = join(stdinHome, "stdin-marker.mjs");
      await writeFile(
        preload,
        `import { writeFileSync } from "node:fs";
import { Readable } from "node:stream";
const iterator = Readable.prototype[Symbol.asyncIterator];
Readable.prototype[Symbol.asyncIterator] = function (...args) {
  if (this === process.stdin) writeFileSync(process.env.T3_STDIN_MARKER, "");
  return iterator.apply(this, args);
};
`,
      );
      const marker = join(stdinHome, "stdin-reached");
      const run = await runWithRuntime(stdinHome, server.origin, {
        preload,
        env: { T3_STDIN_MARKER: marker },
      });
      stdinChild = run.child;
      await waitForFile(marker);
      const lockPath = join(stdinHome, "Library", "Application Support", "AgentDeck", "t3code-connect.lock");
      await assert.rejects(access(lockPath), { code: "ENOENT" });
      run.child.stdin.end(JSON.stringify({ credential: "pairing-fixture" }));
      assert.equal(await run.done, 0, run.output());
    } finally {
      await killAndWait(stdinChild);
      await server?.close();
      await rm(stdinHome, { recursive: true, force: true });
    }
  };

  const runHttpScenario = async () => {
    const httpHome = await mkdtemp(join(tmpdir(), "deck-t3-connect-http-lock-"));
    let heldServer: Awaited<ReturnType<typeof startServer>> | undefined;
    let httpChild: ReturnType<typeof spawn> | undefined;
    try {
      heldServer = await startServer("/api/auth/session");
      const run = await runWithRuntime(httpHome, heldServer.origin);
      httpChild = run.child;
      run.child.stdin.end(
        JSON.stringify({
          sessionId: "fixture-session-id",
          token: "session-fixture",
          method: "bearer-access-token",
          scopes: ["orchestration:read"],
          expiresAt: "2036-12-05T08:41:20.750Z",
        }),
      );
      await heldServer.arrived;
      const lockPath = join(httpHome, "Library", "Application Support", "AgentDeck", "t3code-connect.lock");
      await assert.rejects(access(lockPath), { code: "ENOENT" });
      heldServer.release();
      assert.equal(await run.done, 0, run.output());
    } finally {
      await killAndWait(httpChild);
      heldServer?.release();
      await heldServer?.close();
      await rm(httpHome, { recursive: true, force: true });
    }
  };

  await awaitAllSettled([runStdinScenario(), runHttpScenario()]);
});

test("T3 connector waits for the configuration lock before consuming a one-time pairing code", {
  skip: process.platform !== "darwin",
  timeout: 20_000,
}, async () => {
  const waitForFile = async (path: string) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        await access(path);
        return;
      } catch {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  };
  const createPairingServer = async () => {
    let exchangeRequests = 0;
    const server = createServer(async (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/oauth/token") {
        await request.toArray();
        exchangeRequests++;
        response.end(
          JSON.stringify({ token_type: "Bearer", scope: "orchestration:read", access_token: "access-fixture" }),
        );
      } else {
        response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return {
      origin: `http://127.0.0.1:${address.port}`,
      exchangeRequests: () => exchangeRequests,
      close: () => closeServer(server),
    };
  };
  const base = await mkdtemp(join(tmpdir(), "deck-t3-connect-pairing-lock-"));
  const holderScript = join(base, "holder.mjs");
  const preload = join(base, "lock-marker.mjs");
  const prepare = async (name: string, origin: string) => {
    const home = join(base, name);
    await mkdir(join(home, ".t3", "userdata"), { recursive: true });
    await writeFile(
      join(home, ".t3", "userdata", "server-runtime.json"),
      JSON.stringify({ version: 1, origin, pid: process.pid }),
    );
    const root = join(home, "Library", "Application Support", "AgentDeck");
    await mkdir(root, { recursive: true, mode: 0o700 });
    return { home, root, lockPath: join(root, "t3code-connect.lock") };
  };
  const launchHolder = (home: string, marker: string) => {
    const child = spawn(process.execPath, [holderScript], {
      env: { ...process.env, HOME: home, T3_HOLD_MARKER: marker },
      stdio: "ignore",
    });
    return child;
  };
  const run = (home: string, marker: string, expire: boolean) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, connector.pathname], {
      env: {
        ...process.env,
        HOME: home,
        T3_LOCK_MARKER: marker,
        T3_LOCK_MIN_ATTEMPTS: expire ? "1" : "2",
        T3_SPEED_TIMEOUT: expire ? "1" : "",
      },
      stdio: "pipe",
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    const done = new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
    });
    child.stdin.end(JSON.stringify({ credential: "pairing-fixture" }));
    return { child, done, output: () => output };
  };

  try {
    await writeFile(
      holderScript,
      `import { writeFileSync } from "node:fs";
import { withT3ConfigLock } from ${JSON.stringify(new URL("../scripts/t3-config-lock.mjs", import.meta.url).href)};
await withT3ConfigLock(async () => {
  writeFileSync(process.env.T3_HOLD_MARKER, "");
  await new Promise(() => {});
});
`,
    );
    await writeFile(
      preload,
      `import { writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
const realSetTimeout = globalThis.setTimeout;
if (process.env.T3_SPEED_TIMEOUT === "1") {
  globalThis.setTimeout = (callback, delay, ...rest) => realSetTimeout(callback, delay >= 1000 ? 50 : delay, ...rest);
}
const minContentionAttempts = Number(process.env.T3_LOCK_MIN_ATTEMPTS ?? "1");
let contentionAttempts = 0;
const originalOpen = fsp.open;
fsp.open = async (path, ...rest) => {
  try {
    return await originalOpen(path, ...rest);
  } catch (error) {
    if (
      process.env.T3_LOCK_MARKER &&
      basename(String(path)) === "t3code-connect.lock" &&
      (error?.code === "EAGAIN" || error?.code === "EWOULDBLOCK")
    ) {
      contentionAttempts++;
      if (contentionAttempts === minContentionAttempts) {
        writeFileSync(process.env.T3_LOCK_MARKER, "");
      }
    }
    throw error;
  }
};
syncBuiltinESMExports();
`,
    );

    const runWaiting = async () => {
      const server = await createPairingServer();
      let holder: ReturnType<typeof spawn> | undefined;
      let firstChild: ReturnType<typeof spawn> | undefined;
      try {
        const waiting = await prepare("waiting", server.origin);
        const waitingMarker = join(base, "waiting-hold-marker");
        const waitingAttemptMarker = join(base, "waiting-attempt-marker");
        holder = launchHolder(waiting.home, waitingMarker);
        await waitForFile(waitingMarker);
        const waitingRun = run(waiting.home, waitingAttemptMarker, false);
        firstChild = waitingRun.child;
        await waitForFile(waitingAttemptMarker);
        assert.equal(server.exchangeRequests(), 0, "pairing exchange must wait for the configuration lock");
        const holderPid = holder.pid;
        holder.kill("SIGKILL");
        await new Promise<void>((resolve) => holder?.once("close", () => resolve()));
        holder = undefined;
        assert.equal(await waitingRun.done, 0, waitingRun.output());
        assert.equal(server.exchangeRequests(), 1);
        const saved = JSON.parse(await readFile(join(waiting.root, "t3code.json"), "utf8"));
        assert.deepEqual(saved, { origin: server.origin, token: "access-fixture" });
        assert.equal(await readFile(waiting.lockPath, "utf8"), "");
        assert.deepEqual((await readdir(waiting.root)).sort(), ["t3code-connect.lock", "t3code.json"]);
        assert.ok(holderPid);
      } finally {
        await killAndWait(holder, "SIGKILL");
        await killAndWait(firstChild);
        await server.close();
      }
    };

    const runTimedOut = async () => {
      const server = await createPairingServer();
      let holder: ReturnType<typeof spawn> | undefined;
      let timedOutChild: ReturnType<typeof spawn> | undefined;
      try {
        const timedOut = await prepare("timed-out", server.origin);
        const timedOutHolderMarker = join(base, "timed-out-hold-marker");
        const timedOutAttemptMarker = join(base, "timed-out-attempt-marker");
        holder = launchHolder(timedOut.home, timedOutHolderMarker);
        await waitForFile(timedOutHolderMarker);
        const beforeRequests = server.exchangeRequests();
        const timedOutRun = run(timedOut.home, timedOutAttemptMarker, true);
        timedOutChild = timedOutRun.child;
        assert.equal(await timedOutRun.done, 1, timedOutRun.output());
        await waitForFile(timedOutAttemptMarker);
        assert.equal(server.exchangeRequests(), beforeRequests, "a timed-out lock must not consume the one-time code");
        assert.doesNotMatch(timedOutRun.output(), /pairing-fixture|access-fixture/u);
        assert.equal(JSON.parse(await readFile(timedOut.lockPath, "utf8")).pid, holder.pid);
        assert.deepEqual(await readdir(timedOut.root), ["t3code-connect.lock"]);
      } finally {
        await killAndWait(holder, "SIGKILL");
        await killAndWait(timedOutChild);
        await server.close();
      }
    };

    await awaitAllSettled([runWaiting(), runTimedOut()]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("T3 validation rejects hardlinked private configuration while allowing single-link files and hardlinked runtime", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-validation-"));
  const configPath = join(root, "t3code.json");
  const configAlias = join(root, "t3code-hardlink.json");
  const runtimePath = join(root, "server-runtime.json");
  const runtimeAlias = join(root, "server-runtime-hardlink.json");
  const configRaw = '{"origin":"http://127.0.0.1:3773","token":"fixture-token"}\n';
  try {
    await writeFile(configPath, configRaw, { mode: 0o600 });
    await chmod(configPath, 0o600);
    assert.equal(await readPrivateConfigRaw(configPath), configRaw);

    await link(configPath, configAlias);
    await assert.rejects(readPrivateConfigRaw(configPath), { message: "Unprotected configuration" });

    await rm(configAlias);
    assert.equal(await readPrivateConfigRaw(configPath), configRaw);

    await writeFile(runtimePath, JSON.stringify({ version: 1, origin: "http://127.0.0.1:3773", pid: process.pid }));
    await chmod(runtimePath, 0o644);
    await link(runtimePath, runtimeAlias);
    assert.deepEqual(await readLocalRuntime(runtimePath), {
      version: 1,
      origin: "http://127.0.0.1:3773",
      pid: process.pid,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("writeT3Config tolerates stale PID temp files, syncs before rename, and preserves errors without double-closing", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "deck-t3-write-"));
  const configPath = join(root, "t3code.json");
  const staleTemp = `${configPath}.${process.pid}.tmp`;
  const realOpen = fsp.open;
  const realRename = fsp.rename;
  const realRm = fsp.rm;
  let events: string[] = [];
  let openedTemp = "";
  let closeCalls = 0;
  let failSync: Error | undefined;
  let failClose: Error | undefined;
  let failRename: Error | undefined;
  let failTempRm: Error | undefined;
  try {
    await writeFile(staleTemp, "stale-temp-fixture", { mode: 0o600 });

    context.mock.method(fsp, "open", async (path: Parameters<typeof realOpen>[0], ...rest: unknown[]) => {
      const target = String(path);
      const handle = await (realOpen as (...args: unknown[]) => ReturnType<typeof realOpen>)(path, ...rest);
      if (target.startsWith(`${configPath}.`) && target.endsWith(".tmp")) {
        openedTemp = target;
        const originalWriteFile = handle.writeFile.bind(handle);
        const originalSync = handle.sync.bind(handle);
        const originalClose = handle.close.bind(handle);
        handle.writeFile = async (...args: Parameters<typeof handle.writeFile>) => {
          events.push("write");
          return await originalWriteFile(...args);
        };
        handle.sync = async () => {
          events.push("sync");
          if (failSync) throw failSync;
          await originalSync();
        };
        handle.close = async () => {
          closeCalls++;
          events.push("close");
          if (closeCalls > 1) throw new Error("unexpected second close");
          await originalClose();
          if (failClose) throw failClose;
        };
      }
      return handle;
    });
    context.mock.method(
      fsp,
      "rename",
      async (from: Parameters<typeof realRename>[0], to: Parameters<typeof realRename>[1]) => {
        if (String(to) === configPath) {
          events.push("rename");
          if (failRename) throw failRename;
        }
        await realRename(from, to);
      },
    );
    context.mock.method(
      fsp,
      "rm",
      async (path: Parameters<typeof realRm>[0], options?: Parameters<typeof realRm>[1]) => {
        if (failTempRm && String(path) === openedTemp) throw failTempRm;
        await realRm(path, options);
      },
    );
    syncBuiltinESMExports();

    await writeT3Config(configPath, { origin: "http://127.0.0.1:3773", token: "fixture-token" });
    assert.notEqual(openedTemp, staleTemp);
    assert.match(basename(openedTemp), /^t3code\.json\.\d+\.[0-9a-f-]{36}\.tmp$/u);
    assert.deepEqual(events, ["write", "sync", "close", "rename"]);
    assert.equal(closeCalls, 1);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
      origin: "http://127.0.0.1:3773",
      token: "fixture-token",
    });
    assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    assert.equal(await readFile(staleTemp, "utf8"), "stale-temp-fixture");
    assert.deepEqual((await readdir(root)).sort(), ["t3code.json", `t3code.json.${process.pid}.tmp`]);

    // On rename failure, rethrow the original error without double-closing or leaving temp files behind.
    events = [];
    closeCalls = 0;
    const renameError = Object.assign(new Error("rename failed"), { code: "EIO" });
    failRename = renameError;
    await assert.rejects(
      writeT3Config(configPath, { origin: "http://127.0.0.1:3773", token: "new-token" }),
      (error) => error === renameError,
    );
    assert.deepEqual(events, ["write", "sync", "close", "rename"]);
    assert.equal(closeCalls, 1);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
      origin: "http://127.0.0.1:3773",
      token: "fixture-token",
    });
    assert.deepEqual((await readdir(root)).sort(), ["t3code.json", `t3code.json.${process.pid}.tmp`]);

    // Secondary cleanup errors during rm must not mask the original rename error.
    events = [];
    closeCalls = 0;
    const maskedRenameError = Object.assign(new Error("rename failed with rm failure"), { code: "EXDEV" });
    failRename = maskedRenameError;
    failTempRm = new Error("cleanup rm failed");
    await assert.rejects(
      writeT3Config(configPath, { origin: "http://127.0.0.1:3773", token: "new-token" }),
      (error) => error === maskedRenameError,
    );
    assert.equal(closeCalls, 1);
    await realRm(openedTemp, { force: true });

    // Secondary cleanup errors during close must not mask an earlier sync failure.
    events = [];
    closeCalls = 0;
    failRename = undefined;
    failTempRm = undefined;
    const syncError = Object.assign(new Error("sync failed"), { code: "EIO" });
    failSync = syncError;
    failClose = new Error("cleanup close failed");
    await assert.rejects(
      writeT3Config(configPath, { origin: "http://127.0.0.1:3773", token: "new-token" }),
      (error) => error === syncError,
    );
    assert.deepEqual(events, ["write", "sync", "close"]);
    assert.equal(closeCalls, 1);
    assert.deepEqual((await readdir(root)).sort(), ["t3code.json", `t3code.json.${process.pid}.tmp`]);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await realRm(root, { recursive: true, force: true });
  }
});

async function runIsolatedConnectorCase(
  context: test.TestContext,
  prefix: string,
  label: string,
  input: string,
  handleRequest: (
    request: IncomingMessage,
    response: ServerResponse,
    trackStreamClose: (response: ServerResponse) => void,
  ) => Promise<void> | void,
  options: { expectStreamClose?: boolean } = {},
) {
  const home = await mkdtemp(join(tmpdir(), prefix));
  context.after(async () => {
    await rm(home, { recursive: true, force: true });
  });

  let streamStarted = false;
  let resolveStreamClosed!: () => void;
  const streamClosed = new Promise<void>((resolve) => {
    resolveStreamClosed = resolve;
  });
  const trackStreamClose = (response: ServerResponse) => {
    streamStarted = true;
    response.once("close", resolveStreamClosed);
  };

  const server = createServer(async (request, response) => {
    response.on("error", () => {});
    await handleRequest(request, response, trackStreamClose);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;

    await mkdir(join(home, ".t3", "userdata"), { recursive: true });
    await writeFile(
      join(home, ".t3", "userdata", "server-runtime.json"),
      JSON.stringify({ version: 1, origin, pid: process.pid }),
    );
    const configDir = join(home, "Library", "Application Support", "AgentDeck");
    await mkdir(configDir, { recursive: true });
    const configPath = join(configDir, "t3code.json");
    const originalConfig = JSON.stringify({ origin: "http://127.0.0.1:1", token: "existing-fixture-token" });
    await writeFile(configPath, originalConfig, { mode: 0o600 });

    const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const spawned = spawn(process.execPath, [connector.pathname], {
        env: { ...process.env, HOME: home },
        stdio: "pipe",
      });
      child = spawned;
      let output = "";
      spawned.stdout.on("data", (chunk) => {
        output += chunk;
      });
      spawned.stderr.on("data", (chunk) => {
        output += chunk;
      });
      spawned.on("error", reject);
      spawned.on("close", (code) => resolve({ code, output }));
      spawned.stdin.end(input);
    });

    if (options.expectStreamClose) {
      assert.equal(streamStarted, true, `${label} must start streaming response`);
      await streamClosed;
    }

    return { ...result, configPath, originalConfig };
  } finally {
    child?.kill();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("T3 connector rejects oversized JSON responses on session verification and pairing exchange", {
  skip: process.platform !== "darwin",
  timeout: 15_000,
}, async (context) => {
  const sessionInput = JSON.stringify({
    token: "session-fixture",
    method: "bearer-access-token",
    scopes: ["orchestration:read"],
  });
  const pairingInput = JSON.stringify({ credential: "pairing-fixture" });

  const scenarios = [
    { name: "session-oversized-content-length", input: sessionInput, chunked: false },
    { name: "session-oversized-chunked", input: sessionInput, chunked: true },
    { name: "token-oversized-content-length", input: pairingInput, chunked: false },
    { name: "token-oversized-chunked", input: pairingInput, chunked: true },
  ] as const;

  await Promise.all(
    scenarios.map(async (scenario) => {
      let shellRequests = 0;
      const { code, output, configPath, originalConfig } = await runIsolatedConnectorCase(
        context,
        "deck-t3-response-bounds-",
        scenario.name,
        scenario.input,
        async (request, response, trackStreamClose) => {
          if (request.url === "/api/auth/session") {
            if (scenario.name === "session-oversized-content-length") {
              response.setHeader("content-type", "application/json");
              response.end(
                JSON.stringify({
                  authenticated: true,
                  sessionMethod: "bearer-access-token",
                  scopes: ["orchestration:read"],
                  padding: "a".repeat(17_000),
                }),
              );
              return;
            }
            if (scenario.name === "session-oversized-chunked") {
              trackStreamClose(response);
              response.writeHead(200, { "content-type": "application/json" });
              response.write(
                '{"authenticated":true,"sessionMethod":"bearer-access-token","scopes":["orchestration:read"],"padding":"',
              );
              for (let i = 0; i < 5; i++) {
                if (response.destroyed) break;
                response.write("a".repeat(4096));
              }
              return;
            }
          }
          if (request.url === "/oauth/token") {
            await request.toArray();
            if (scenario.name === "token-oversized-content-length") {
              response.setHeader("content-type", "application/json");
              response.end(
                JSON.stringify({
                  token_type: "Bearer",
                  scope: "orchestration:read",
                  access_token: "oversized-access-fixture",
                  padding: "b".repeat(17_000),
                }),
              );
              return;
            }
            if (scenario.name === "token-oversized-chunked") {
              trackStreamClose(response);
              response.writeHead(200, { "content-type": "application/json" });
              response.write(
                '{"token_type":"Bearer","scope":"orchestration:read","access_token":"oversized-access-fixture","padding":"',
              );
              for (let i = 0; i < 5; i++) {
                if (response.destroyed) break;
                response.write("b".repeat(4096));
              }
              return;
            }
          }
          shellRequests++;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
        },
        { expectStreamClose: scenario.chunked },
      );

      assert.equal(code, 1, `${scenario.name}: ${output}`);
      assert.match(output, /T3 Code connection failed/u, scenario.name);
      assert.doesNotMatch(output, /session-fixture|pairing-fixture|oversized-access-fixture/u, scenario.name);
      assert.equal(shellRequests, 0, `${scenario.name} must fail before shell verification`);
      assert.equal(await readFile(configPath, "utf8"), originalConfig, scenario.name);
      assert.equal((await stat(configPath)).mode & 0o777, 0o600, scenario.name);
    }),
  );
});

test("T3 connector rejects non-object JSON payloads and cancels non-OK error bodies cleanly", {
  skip: process.platform !== "darwin",
  timeout: 15_000,
}, async (context) => {
  type ResponsePlan =
    | { kind: "json"; status: number; raw: string }
    | { kind: "streaming-error"; status: number; chunk: string };

  const sessionInput = JSON.stringify({
    token: "session-fixture",
    method: "bearer-access-token",
    scopes: ["orchestration:read"],
  });
  const pairingInput = JSON.stringify({ credential: "pairing-fixture" });

  const cases: readonly {
    label: string;
    input: string;
    plan: ResponsePlan;
    forbiddenOutput: RegExp;
  }[] = [
    ...(["null", "[]", '"scalar"', "42"] as const).flatMap((raw) => [
      {
        label: `pairing ${raw}`,
        input: pairingInput,
        plan: { kind: "json" as const, status: 200, raw },
        forbiddenOutput: /TypeError|session-fixture|pairing-fixture/u,
      },
      {
        label: `session ${raw}`,
        input: sessionInput,
        plan: { kind: "json" as const, status: 200, raw },
        forbiddenOutput: /TypeError|session-fixture|pairing-fixture/u,
      },
    ]),
    {
      label: "pairing 500 body",
      input: pairingInput,
      plan: { kind: "json", status: 500, raw: '{"error":"internal"}' },
      forbiddenOutput: /session-fixture|pairing-fixture|upstream error/u,
    },
    {
      label: "session 500 body",
      input: sessionInput,
      plan: { kind: "json", status: 500, raw: '{"error":"internal"}' },
      forbiddenOutput: /session-fixture|pairing-fixture|upstream error/u,
    },
    {
      label: "pairing 500 streaming",
      input: pairingInput,
      plan: { kind: "streaming-error", status: 500, chunk: "upstream error" },
      forbiddenOutput: /session-fixture|pairing-fixture|upstream error/u,
    },
    {
      label: "session 500 streaming",
      input: sessionInput,
      plan: { kind: "streaming-error", status: 500, chunk: "upstream error" },
      forbiddenOutput: /session-fixture|pairing-fixture|upstream error/u,
    },
  ];

  await Promise.all(
    cases.map(async ({ label, input, plan, forbiddenOutput }) => {
      let shellRequests = 0;
      const { code, output, configPath, originalConfig } = await runIsolatedConnectorCase(
        context,
        "deck-t3-response-errors-",
        label,
        input,
        async (request, response, trackStreamClose) => {
          if (request.url === "/oauth/token") {
            await request.toArray();
          }
          if (request.url === "/oauth/token" || request.url === "/api/auth/session") {
            if (plan.kind === "streaming-error") {
              trackStreamClose(response);
              response.writeHead(plan.status, { "content-type": "text/plain" });
              response.write(plan.chunk);
              return;
            }
            response.writeHead(plan.status, { "content-type": "application/json" });
            response.end(plan.raw);
            return;
          }
          shellRequests++;
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
        },
        { expectStreamClose: plan.kind === "streaming-error" },
      );

      assert.equal(code, 1, `${label}: ${output}`);
      assert.match(output, /T3 Code connection failed/u, label);
      assert.doesNotMatch(output, forbiddenOutput, label);
      assert.equal(shellRequests, 0, `${label} must not reach shell verification`);
      assert.equal(await readFile(configPath, "utf8"), originalConfig, label);
    }),
  );
});

test("T3 SSH monitoring rejects command syntax and SSH options before starting a connection", async () => {
  const { t3SshRequest, validateSshConnection } = await import("#t3code");
  for (const host of ["-oProxyCommand=command", "host;command", "host\ncommand", "ssh user@host", "$(command)"]) {
    await assert.rejects(t3SshRequest(host, {}, new AbortController().signal), /Invalid T3 SSH host/u);
  }
  assert.throws(
    () => validateSshConnection({ host: "saved-host", environmentId: "identity", token: "token\nheader" }),
    /Invalid T3 SSH connection/u,
  );
});
