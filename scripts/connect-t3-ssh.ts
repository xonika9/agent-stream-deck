import { join } from "node:path";
import { agentDeckStateRoot } from "../src/runtime/paths.js";
import { readT3Config, writeT3Config } from "./t3-config-file.mjs";
import { withT3ConfigLock } from "./t3-config-lock.mjs";
import { MAX_SAVED_CONNECTIONS } from "./t3-validation.mjs";
import { t3SshRequest, validateSshConnection, validateSshHost } from "#t3code";

function parseArgs(argv: string[]): { host: string; replace: boolean } {
  if (argv.length === 1) return { host: argv[0]!, replace: false };
  if (argv.length === 2 && argv[0] === "--replace") return { host: argv[1]!, replace: true };
  if (argv.length === 2 && argv[1] === "--replace") return { host: argv[0]!, replace: true };
  throw new Error("Expected one SSH alias and optional --replace flag");
}

type SshConnection = ReturnType<typeof validateSshConnection>;

async function readSaved(root: string, host: string) {
  const config = await readT3Config(join(root, "t3code.json"));
  const saved = config.sshConnections ?? [];
  if (!Array.isArray(saved) || saved.length > MAX_SAVED_CONNECTIONS) throw new Error("Invalid saved connections");
  let targetEntryInvalid = false;
  const connections = saved.flatMap((entry) => {
    try {
      return [validateSshConnection(entry)];
    } catch {
      if (entry && typeof entry === "object" && (entry as { host?: unknown }).host === host) targetEntryInvalid = true;
      return [];
    }
  });
  return { config, connections, targetEntryInvalid, dropped: saved.length - connections.length };
}

function withConnection(connections: SshConnection[], paired: SshConnection): SshConnection[] {
  const existingIndex = connections.findIndex((item) => item.host === paired.host);
  if (connections.some((item, index) => index !== existingIndex && item.environmentId === paired.environmentId))
    throw new Error("Duplicate environment");
  if (existingIndex < 0) {
    if (connections.length >= MAX_SAVED_CONNECTIONS) throw new Error("Connection limit");
    return [...connections, paired];
  }
  return connections.map((item, index) => (index === existingIndex ? paired : item));
}

async function connect() {
  if (process.platform !== "darwin") throw new Error("T3 Code SSH connection is supported on macOS only");
  const { host, replace } = parseArgs(process.argv.slice(2));
  validateSshHost(host);
  let root = agentDeckStateRoot("darwin");
  let saved = await readSaved(root, host);
  if (saved.targetEntryInvalid && !replace) {
    throw new Error("Saved SSH connection for this host is invalid; re-run with --replace.");
  }
  const existing = saved.connections.find((connection) => connection.host === host);
  let paired: SshConnection | undefined;
  if (existing && !replace) {
    await t3SshRequest(host, existing, new AbortController().signal);
  } else {
    if (!existing && saved.connections.length >= MAX_SAVED_CONNECTIONS) throw new Error("Connection limit");
    const reply = await t3SshRequest(host, { pair: true }, new AbortController().signal);
    paired = validateSshConnection({ ...(reply as object), host });
  }
  // Pairing can outlast the launcher's wait for this lock, so CodexDeck may have become AgentDeck by now.
  // The lock already created the directory; creating it here could bring the old one back.
  const currentRoot = agentDeckStateRoot("darwin");
  if (currentRoot !== root) {
    root = currentRoot;
    saved = await readSaved(root, host);
  }
  const { config, connections, dropped } = saved;
  await writeT3Config(join(root, "t3code.json"), {
    ...config,
    sshConnections: paired ? withConnection(connections, paired) : connections,
  });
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
