import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, stat, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const connector = new URL("../scripts/connect-t3.mjs", import.meta.url);

test("T3 connector requests only read access, saves a protected token, and never prints credentials", {
  skip: process.platform !== "darwin",
}, async () => {
  const home = await mkdtemp(join(tmpdir(), "deck-t3-connect-"));
  const server = createServer(async (request, response) => {
    if (request.url === "/oauth/token") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const params = new URLSearchParams(body);
      assert.equal(params.get("scope"), "orchestration:read");
      assert.equal(params.get("subject_token"), "pairing-fixture");
      assert.equal(params.get("client_label"), "AgentDeck");
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({ token_type: "Bearer", scope: "orchestration:read", access_token: "access-fixture" }),
      );
    } else {
      assert.equal(request.url, "/api/orchestration/shell");
      assert.equal(request.headers.authorization, "Bearer access-fixture");
      assert.equal(request.headers["x-t3-orchestration-protocol"], "2");
      response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const run = (input: string) =>
    new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [connector.pathname], {
        env: { ...process.env, HOME: home },
        stdio: "pipe",
      });
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, output }));
      child.stdin.end(input);
    });
  try {
    await mkdir(join(home, ".t3", "userdata"), { recursive: true });
    await writeFile(
      join(home, ".t3", "userdata", "server-runtime.json"),
      JSON.stringify({ version: 1, origin, pid: process.pid }),
    );
    // Only the pre-rename directory exists: connect must keep using it until the launcher moves it.
    const privateRoot = join(home, "Library", "Application Support", "CodexDeck");
    await mkdir(privateRoot, { recursive: true });
    const remote = { host: "fixture-host", environmentId: "fixture-environment", token: "remote-fixture" };
    await writeFile(join(privateRoot, "t3code.json"), JSON.stringify({ sshConnections: [remote] }), { mode: 0o600 });
    const result = await run(JSON.stringify({ credential: "pairing-fixture" }));
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /T3 Code connected/u);
    assert.doesNotMatch(result.output, /pairing-fixture|access-fixture/u);
    const configPath = join(home, "Library", "Application Support", "CodexDeck", "t3code.json");
    const contents = await readFile(configPath, "utf8");
    assert.deepEqual(JSON.parse(contents), { origin, token: "access-fixture", sshConnections: [remote] });
    assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    await assert.rejects(stat(join(home, "Library", "Application Support", "AgentDeck")), { code: "ENOENT" });
    const invalid = await run('{"credential":"private-malformed-fixture"');
    assert.equal(invalid.code, 1);
    assert.doesNotMatch(invalid.output, /private-malformed-fixture/u);
    assert.equal(await readFile(configPath, "utf8"), contents);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

test("T3 connector accepts a pre-issued read-only bearer session and rejects broader scopes", {
  skip: process.platform !== "darwin",
}, async () => {
  const home = await mkdtemp(join(tmpdir(), "deck-t3-session-"));
  let serverScopes: string[] = ["orchestration:read"];
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/api/auth/session") {
      assert.equal(request.headers.authorization, "Bearer session-fixture");
      response.end(
        JSON.stringify({
          authenticated: true,
          sessionMethod: "bearer-access-token",
          scopes: serverScopes,
          expiresAt: "2036-12-05T08:41:20.750Z",
        }),
      );
    } else {
      assert.equal(request.url, "/api/orchestration/shell");
      assert.equal(request.headers.authorization, "Bearer session-fixture");
      assert.equal(request.headers["x-t3-orchestration-protocol"], "2");
      response.end(JSON.stringify({ schemaVersion: 2, threads: [] }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const run = (input: string) =>
    new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [connector.pathname], {
        env: { ...process.env, HOME: home },
        stdio: "pipe",
      });
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, output }));
      child.stdin.end(input);
    });
  try {
    await mkdir(join(home, ".t3", "userdata"), { recursive: true });
    await writeFile(
      join(home, ".t3", "userdata", "server-runtime.json"),
      JSON.stringify({ version: 1, origin, pid: process.pid }),
    );
    const issued = {
      sessionId: "fixture-session-id",
      token: "session-fixture",
      method: "bearer-access-token",
      scopes: ["orchestration:read"],
      expiresAt: "2036-12-05T08:41:20.750Z",
    };
    const result = await run(JSON.stringify(issued));
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /T3 Code connected/u);
    assert.doesNotMatch(result.output, /session-fixture/u);
    const configPath = join(home, "Library", "Application Support", "AgentDeck", "t3code.json");
    const saved = await readFile(configPath, "utf8");
    assert.deepEqual(JSON.parse(saved), { origin, token: "session-fixture" });
    assert.equal((await stat(configPath)).mode & 0o777, 0o600);

    // Reject broader scopes in stdin JSON before contacting the server.
    const broadStdin = await run(
      JSON.stringify({
        ...issued,
        token: "broad-stdin-token",
        scopes: ["orchestration:read", "orchestration:operate"],
      }),
    );
    assert.equal(broadStdin.code, 1);
    assert.doesNotMatch(broadStdin.output, /broad-stdin-token/u);
    assert.equal(await readFile(configPath, "utf8"), saved);

    // Reject a token when the live server reports broader scopes than stdin claimed.
    serverScopes = ["orchestration:read", "settings:write"];
    const broadServer = await run(JSON.stringify(issued));
    assert.equal(broadServer.code, 1);
    assert.doesNotMatch(broadServer.output, /session-fixture/u);
    assert.equal(await readFile(configPath, "utf8"), saved);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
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
