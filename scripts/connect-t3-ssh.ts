import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { agentDeckStateRoot } from "../src/runtime/paths.js";
import { readT3Config, writeT3Config } from "./t3-config-file.mjs";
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
  const config = await readT3Config(path);
  const saved = config.sshConnections ?? [];
  if (!Array.isArray(saved) || saved.length > 8) throw new Error("Invalid saved connections");
  let targetEntryInvalid = false;
  const connections = saved.flatMap((entry) => {
    try {
      return [validateSshConnection(entry)];
    } catch {
      if (entry && typeof entry === "object" && (entry as { host?: unknown }).host === host) targetEntryInvalid = true;
      return [];
    }
  });
  const dropped = saved.length - connections.length;
  if (targetEntryInvalid && !replace) {
    throw new Error("Saved SSH connection for this host is invalid; re-run with --replace.");
  }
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
  await writeT3Config(path, { ...config, sshConnections: connections });
  if (dropped > 0)
    console.warn(`Removed ${dropped} invalid saved SSH connection(s) from the configuration; pair those hosts again.`);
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
