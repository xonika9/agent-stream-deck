import { homedir } from "node:os";
import { join } from "node:path";
import { readT3Config, writeT3Config } from "./t3-config-file.mjs";
import { t3StateRoot, withT3ConfigLock } from "./t3-config-lock.mjs";
import { isT3Token, readLocalRuntime } from "./t3-validation.mjs";

const SHELL_PATH = "/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1";
const MAX_STDIN_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = MAX_STDIN_BYTES;
const REQUIRED_SCOPE = "orchestration:read";

function isReadOnlyScopes(scopes) {
  return Array.isArray(scopes) && scopes.length === 1 && scopes[0] === REQUIRED_SCOPE;
}

function responseSizeAllowed(response, maximumBytes) {
  const length = response.headers.get("content-length");
  return length === null || (/^\d+$/u.test(length) && Number(length) <= maximumBytes);
}

async function cancelResponseBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    /* The body may already be closed or locked by a previous reader. */
  }
}

async function readBoundedJsonObject(response, maximumBytes, invalidMessage) {
  if (!responseSizeAllowed(response, maximumBytes)) {
    await cancelResponseBody(response);
    throw new Error("T3 Code response is too large.");
  }
  const body = response.body;
  if (!body) throw new Error(invalidMessage);
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximumBytes) throw new Error("T3 Code response is too large.");
      chunks.push(next.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const parsed = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(invalidMessage);
  }
  return parsed;
}

function parseStdin(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    if (!isT3Token(trimmed)) throw new Error("Expected a T3 session or pairing credential on stdin.");
    return { kind: "pairing", credential: trimmed };
  }
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Expected a T3 session or pairing credential on stdin.");
  if ("token" in parsed && !("credential" in parsed)) {
    if (parsed.method !== "bearer-access-token" || !isReadOnlyScopes(parsed.scopes) || !isT3Token(parsed.token))
      throw new Error("Expected a read-only bearer session JSON on stdin.");
    return { kind: "session", token: parsed.token };
  }
  if ("credential" in parsed && !("token" in parsed)) {
    if (!isT3Token(parsed.credential)) throw new Error("Expected a T3 pairing credential on stdin.");
    return { kind: "pairing", credential: parsed.credential };
  }
  throw new Error("Expected a T3 session or pairing credential on stdin.");
}

async function verifySession(origin, token) {
  const check = await fetch(`${origin}/api/auth/session`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(4000),
  });
  if (!check.ok) {
    await cancelResponseBody(check);
    throw new Error("T3 Code rejected the session; configuration was not changed.");
  }
  const verified = await readBoundedJsonObject(
    check,
    MAX_RESPONSE_BYTES,
    "T3 Code session is not a read-only bearer token.",
  );
  if (
    verified.authenticated !== true ||
    verified.sessionMethod !== "bearer-access-token" ||
    !isReadOnlyScopes(verified.scopes)
  )
    throw new Error("T3 Code session is not a read-only bearer token.");
}

async function exchangePairing(origin, credential) {
  const exchange = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(4000),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope: REQUIRED_SCOPE,
      client_label: "AgentDeck",
      client_device_type: "desktop",
      client_os: "macOS",
    }),
  });
  if (!exchange.ok) {
    await cancelResponseBody(exchange);
    throw new Error("T3 Code rejected pairing; configuration was not changed.");
  }
  const session = await readBoundedJsonObject(
    exchange,
    MAX_RESPONSE_BYTES,
    "T3 Code did not issue a read-only session.",
  );
  const token = session.access_token;
  if (session.token_type !== "Bearer" || session.scope !== REQUIRED_SCOPE || !isT3Token(token))
    throw new Error("T3 Code did not issue a read-only session.");
  return token;
}

async function verifyShell(origin, token) {
  const response = await fetch(`${origin}${SHELL_PATH}`, {
    headers: { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" },
    redirect: "error",
    signal: AbortSignal.timeout(4000),
  });
  await cancelResponseBody(response);
  if (!response.ok) throw new Error("T3 Code rejected the connection; configuration was not changed.");
}

async function resolveConnection() {
  if (process.platform !== "darwin") throw new Error("T3 Code task collection is currently supported on macOS.");
  const chunks = [];
  let inputBytes = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    inputBytes += bytes.length;
    if (inputBytes > MAX_STDIN_BYTES) throw new Error("Token input is too large.");
    chunks.push(bytes);
  }
  const credentialInput = parseStdin(Buffer.concat(chunks, inputBytes).toString("utf8"));
  const runtime = await readLocalRuntime(join(homedir(), ".t3", "userdata", "server-runtime.json"));
  process.kill(runtime.pid, 0);
  if (credentialInput.kind === "session") {
    await verifySession(runtime.origin, credentialInput.token);
    await verifyShell(runtime.origin, credentialInput.token);
    return { kind: "session", origin: runtime.origin, token: credentialInput.token };
  }
  return { kind: "pairing", origin: runtime.origin, credential: credentialInput.credential };
}

async function saveConnection({ origin, token }) {
  // The lock already created the directory. Creating it here could bring back a CodexDeck the launcher just moved.
  let root = t3StateRoot();
  let config = await readT3Config(join(root, "t3code.json"));
  const currentRoot = t3StateRoot();
  if (currentRoot !== root) {
    root = currentRoot;
    config = await readT3Config(join(root, "t3code.json"));
  }
  await writeT3Config(join(root, "t3code.json"), { ...config, origin, token });
}

try {
  const connection = await resolveConnection();
  if (connection.kind === "pairing") {
    await withT3ConfigLock(async () => {
      const token = await exchangePairing(connection.origin, connection.credential);
      await verifyShell(connection.origin, token);
      await saveConnection({ origin: connection.origin, token });
    });
  } else {
    await withT3ConfigLock(() => saveConnection(connection));
  }
  console.log("T3 Code connected. Select T3 Code or All in any Agent key's settings.");
} catch {
  console.error(
    "T3 Code connection failed. Check the running local server and issue a read-only session; existing configuration was preserved unless connection succeeded.",
  );
  process.exitCode = 1;
}
