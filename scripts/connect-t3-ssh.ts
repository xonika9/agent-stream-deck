import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { agentDeckStateRoot } from "../src/runtime/paths.js";
import { withT3ConfigLock } from "./t3-config-lock.mjs";
import { t3SshRequest, validateSshConnection, validateSshHost } from "#t3code";

function parseArgs(argv: string[]): { host: string; replace: boolean } {
  if (argv.length === 1) return { host: argv[0]!, replace: false };
  if (argv.length === 2 && argv[0] === "--replace") return { host: argv[1]!, replace: true };
  if (argv.length === 2 && argv[1] === "--replace") return { host: argv[0]!, replace: true };
  throw new Error("Expected one SSH alias and optional --replace flag");
}

async function connect() {
  if (process.platform !== "darwin") throw new Error("T3 Code SSH connection is supported on macOS only");
  const { host, replace } = parseArgs(process.argv.slice(2));
  validateSshHost(host);
  const root = agentDeckStateRoot("darwin");
  const path = join(root, "t3code.json");
  let config: Record<string, unknown> = {};
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 16384)
        throw new Error("Unprotected configuration");
      const parsed: unknown = JSON.parse(await file.readFile("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid configuration");
      config = parsed as Record<string, unknown>;
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const saved = config.sshConnections ?? [];
  if (!Array.isArray(saved) || saved.length > 8) throw new Error("Invalid saved connections");
  const connections = saved.map(validateSshConnection);
  // Reuse an already authenticated session unless --replace explicitly asks for a fresh one.
  const existingIndex = connections.findIndex((connection) => connection.host === host);
  if (existingIndex >= 0 && !replace) {
    await t3SshRequest(host, connections[existingIndex]!, new AbortController().signal);
  } else {
    if (existingIndex < 0 && connections.length >= 8) throw new Error("Connection limit");
    const paired = await t3SshRequest(host, { pair: true }, new AbortController().signal);
    const connection = validateSshConnection({ ...(paired as object), host });
    if (connections.some((item, index) => index !== existingIndex && item.environmentId === connection.environmentId))
      throw new Error("Duplicate environment");
    if (existingIndex >= 0) connections[existingIndex] = connection;
    else connections.push(connection);
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const contents = `${JSON.stringify({ ...config, sshConnections: connections })}\n`;
  if (Buffer.byteLength(contents) > 16384) throw new Error("Configuration too large");
  const temporary = `${path}.${process.pid}.tmp`;
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(contents);
    await file.close();
    await rename(temporary, path);
  } catch (error) {
    await file.close();
    await rm(temporary, { force: true });
    throw error;
  }
  console.log("T3 Code SSH read-only connection ready; existing local connection preserved.");
}

try {
  await withT3ConfigLock(connect);
} catch {
  console.error(
    "T3 Code SSH connection failed. Check the saved SSH alias, known host, running T3 server and remote Python 3. Existing configuration was preserved.",
  );
  process.exitCode = 1;
}
