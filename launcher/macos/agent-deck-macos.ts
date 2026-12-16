import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, hostname, platform, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyRuntimeOverride, cancelResponseBody, readBoundedJson, verifyMicroRuntime } from "#codex";
import { agentDeckStateRoot, stateRoots } from "../../src/runtime/paths.js";
import {
  createWatcherPolicyState,
  evaluateWatcherPolicy,
  resumeWatcherPolicyState,
  type WatcherPolicyState,
} from "./watcher-policy.js";

const CODEX_BUNDLE_ID = "com.openai.codex";
const AGENT_LABEL = "com.xonika9.agent-deck.watcher";
// Pre-rename service and runtime names. The installer stops and removes that LaunchAgent before it
// moves the legacy state directory, so the old watcher cannot keep writing into the old location.
const LEGACY_AGENT_LABEL = "com.simeo.codex-deck.watcher";
const LEGACY_RUNTIME_NAME = "codex-deck-macos.mjs";
const LAUNCH_AGENTS_ROOT = join(homedir(), "Library", "LaunchAgents");
const LAUNCH_AGENT_PATH = join(LAUNCH_AGENTS_ROOT, `${AGENT_LABEL}.plist`);
const LEGACY_LAUNCH_AGENT_PATH = join(LAUNCH_AGENTS_ROOT, `${LEGACY_AGENT_LABEL}.plist`);
// `root` follows the legacy directory until install moves it, then switches to the new one.
const statePaths = {
  root: agentDeckStateRoot("darwin"),
  get bridge() {
    return join(this.root, "codex-micro-bridge.json");
  },
  get host() {
    return join(this.root, "host.json");
  },
  get watcherState() {
    return join(this.root, "watcher-state.json");
  },
  get watcherLog() {
    return join(this.root, "watcher.log");
  },
  get watcherStderr() {
    return join(this.root, "watcher.stderr.log");
  },
  get watcherLock() {
    return join(this.root, "watcher.lock");
  },
  get runtime() {
    return join(this.root, "agent-deck-macos.mjs");
  },
  get watcherLauncher() {
    return join(this.root, "watcher-launch.sh");
  },
};
const POLL_MS = 1_000;
const LOG_LIMIT_BYTES = 1_000_000;
const INSTALLATION_METADATA_LIMIT = 128;
const PROCESS_LISTING_TIMEOUT_MS = 5_000;
const METADATA_DISCOVERY_TIMEOUT_MS = 2_000;

type CodexInstallation = {
  appPath: string;
  bundleId: string;
  version: string;
  buildVersion: string;
  executableName: string;
  executablePath: string;
};

const installationMetadata = new Map<string, { fingerprint: string; installation: CodexInstallation | null }>();

function plistFingerprint(value: Stats): string {
  return [value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs].join(":");
}

type MainProcess = {
  pid: number;
  ppid: number;
  startedAt: string;
  command: string;
  generation: string;
  installation: CodexInstallation;
};

const HOST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOST_CODEX_VERSION_LIMIT = 64;

type HostState = { hostId: string; hostName: string; platform: "darwin"; codexVersion?: string };
type BridgeState = HostState & {
  port: number;
  updatedAt: string;
  codexVersion: string;
};

function run(command: string, args: string[], options: { allowFailure?: boolean; timeoutMs?: number } = {}): string {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
  });
  const failed = result.error != null || result.status !== 0;
  if (failed) {
    if (options.allowFailure) return "";
    const detail = result.error
      ? result.error.message
      : (result.stderr || result.stdout || `${command} exited ${result.status}`).trim();
    throw new Error(detail);
  }
  if (typeof result.stdout !== "string") {
    if (options.allowFailure) return "";
    throw new Error(`${command} produced no output.`);
  }
  return result.stdout.trim();
}

function plistValue(infoPath: string, key: string): string {
  return run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", infoPath], {
    timeoutMs: METADATA_DISCOVERY_TIMEOUT_MS,
  });
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function parseProcessRows(output: string): Array<{ pid: number; ppid: number; startedAt: string; command: string }> {
  const rows: Array<{ pid: number; ppid: number; startedAt: string; command: string }> = [];
  const pattern = /^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/;
  for (const line of output.split("\n")) {
    const match = line.match(pattern);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), startedAt: match[3]!, command: match[4]! });
  }
  return rows;
}

function processRows(): ReturnType<typeof parseProcessRows> {
  const output = run("/bin/ps", ["-axo", "pid=,ppid=,lstart=,command="], {
    timeoutMs: PROCESS_LISTING_TIMEOUT_MS,
  });
  const rows = parseProcessRows(output);
  if (rows.length === 0) throw new Error("The process listing was empty or unreadable.");
  return rows;
}

function appPathFromExecutable(command: string): string | null {
  const match = command.match(/^(.+?\.app)\/Contents\/MacOS\/[^/]+(?:\s|$)/);
  return match?.[1] ?? null;
}

async function installationFromApp(appPath: string): Promise<CodexInstallation | null> {
  const infoPath = join(appPath, "Contents", "Info.plist");
  try {
    const fingerprint = plistFingerprint(await stat(infoPath));
    const cached = installationMetadata.get(appPath);
    let installation: CodexInstallation | null;
    if (cached?.fingerprint === fingerprint) {
      installation = cached.installation;
    } else {
      const bundleId = plistValue(infoPath, "CFBundleIdentifier");
      installation = null;
      if (bundleId === CODEX_BUNDLE_ID) {
        const executableName = plistValue(infoPath, "CFBundleExecutable");
        installation = {
          appPath,
          bundleId,
          version: plistValue(infoPath, "CFBundleShortVersionString"),
          buildVersion: plistValue(infoPath, "CFBundleVersion"),
          executableName,
          executablePath: join(appPath, "Contents", "MacOS", executableName),
        };
      }
    }
    if (installation && !(await stat(installation.executablePath)).isFile()) {
      throw new Error(`Codex executable is not a file: ${installation.executablePath}`);
    }
    // Separate plutil reads must describe one unchanged file, including atomic replacements.
    if (fingerprint !== plistFingerprint(await stat(infoPath))) {
      installationMetadata.delete(appPath);
      return null;
    }
    installationMetadata.set(appPath, { fingerprint, installation });
    while (installationMetadata.size > INSTALLATION_METADATA_LIMIT) {
      installationMetadata.delete(installationMetadata.keys().next().value!);
    }
    return installation ? { ...installation } : null;
  } catch {
    installationMetadata.delete(appPath);
    return null;
  }
}

async function standardAppCandidates(): Promise<string[]> {
  const roots = ["/Applications", join(homedir(), "Applications")];
  const found: string[] = [];
  for (const root of roots) {
    try {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.endsWith(".app")) found.push(join(root, entry.name));
      }
    } catch {
      /* The optional app directory may not exist. */
    }
  }
  return found;
}

export async function discoverCodexInstallation(): Promise<CodexInstallation> {
  if (platform() !== "darwin") throw new Error("The macOS launcher only runs on macOS.");
  const candidates: string[] = [];
  if (process.env.CODEX_DECK_APP_PATH) candidates.push(resolve(process.env.CODEX_DECK_APP_PATH));

  for (const row of processRows()) {
    if (row.ppid !== 1) continue;
    const appPath = appPathFromExecutable(row.command);
    if (appPath) candidates.push(appPath);
  }

  const spotlight = run("/usr/bin/mdfind", [`kMDItemCFBundleIdentifier == '${CODEX_BUNDLE_ID}'`], {
    allowFailure: true,
    timeoutMs: METADATA_DISCOVERY_TIMEOUT_MS,
  });
  if (spotlight) candidates.push(...spotlight.split("\n").filter((path) => path.endsWith(".app")));
  candidates.push(...(await standardAppCandidates()));

  const uniqueCandidates = new Set(candidates);
  for (const cachedPath of installationMetadata.keys()) {
    if (!uniqueCandidates.has(cachedPath)) installationMetadata.delete(cachedPath);
  }
  const installations: CodexInstallation[] = [];
  for (const candidate of uniqueCandidates) {
    if (!(await isDirectory(candidate))) {
      installationMetadata.delete(candidate);
      continue;
    }
    const installation = await installationFromApp(candidate);
    if (installation) installations.push(installation);
  }
  if (installations.length === 0) {
    throw new Error(`No installed Codex app with bundle identifier ${CODEX_BUNDLE_ID} was found.`);
  }

  const runningPaths = new Set(
    processRows()
      .filter((row) => row.ppid === 1)
      .map((row) => appPathFromExecutable(row.command)),
  );
  installations.sort((left, right) => {
    const running = Number(runningPaths.has(right.appPath)) - Number(runningPaths.has(left.appPath));
    return running || right.version.localeCompare(left.version, undefined, { numeric: true });
  });
  return installations[0]!;
}

function findMainProcess(installation: CodexInstallation): MainProcess | null {
  const row = processRows().find(
    (candidate) =>
      candidate.ppid === 1 &&
      (candidate.command === installation.executablePath ||
        candidate.command.startsWith(`${installation.executablePath} `)),
  );
  if (!row) return null;
  return {
    ...row,
    generation: `${row.pid}:${row.startedAt}:${installation.executablePath}`,
    installation,
  };
}

export function parseDebugPort(command: string): number | null {
  const port = Number(command.match(/(?:^|\s)--remote-debugging-port(?:=|\s+)(\d+)(?:\s|$)/)?.[1]);
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
}

function hasLoopbackDebugAddress(command: string): boolean {
  return /(?:^|\s)--remote-debugging-address(?:=|\s+)127\.0\.0\.1(?:\s|$)/.test(command);
}

async function fetchJson<T>(url: string, timeout = 1_000): Promise<T> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeout) });
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new Error(`${url} returned HTTP ${response.status}.`);
  }
  return await readBoundedJson<T>(response);
}

async function healthyDebugPort(main: MainProcess | null): Promise<number | null> {
  if (!main || !hasLoopbackDebugAddress(main.command)) return null;
  const port = parseDebugPort(main.command);
  if (!port) return null;
  try {
    await fetchJson(`http://127.0.0.1:${port}/json/version`, 750);
    const targets = await fetchJson<Array<{ type?: string; url?: string }>>(`http://127.0.0.1:${port}/json/list`, 750);
    return targets.some((target) => target.type === "page" && target.url?.startsWith("app://")) ? port : null;
  } catch {
    return null;
  }
}

async function chooseLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

async function atomicWrite(path: string, contents: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  let created = false;
  try {
    await writeFile(temporary, contents, { encoding: "utf8", mode, flag: "wx" });
    created = true;
    await chmod(temporary, mode);
    await rename(temporary, path);
  } catch (error) {
    if (created || (error as NodeJS.ErrnoException).code !== "EEXIST") {
      await rm(temporary, { force: true }).catch(() => {});
    }
    throw error;
  }
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

async function computerName(): Promise<string> {
  const name = run("/usr/sbin/scutil", ["--get", "ComputerName"], {
    allowFailure: true,
    timeoutMs: METADATA_DISCOVERY_TIMEOUT_MS,
  });
  return name || hostname();
}

async function hostState(): Promise<HostState> {
  const existing = await readJson<Partial<HostState>>(statePaths.host);
  const hostId =
    typeof existing?.hostId === "string" && HOST_ID_PATTERN.test(existing.hostId) ? existing.hostId : randomUUID();
  const codexVersion =
    typeof existing?.codexVersion === "string" && existing.codexVersion.trim()
      ? existing.codexVersion.trim().slice(0, HOST_CODEX_VERSION_LIMIT)
      : undefined;
  const value: HostState = {
    hostId,
    hostName: (await computerName()).trim() || hostname(),
    platform: "darwin",
    ...(codexVersion ? { codexVersion } : {}),
  };
  if (
    !existing ||
    existing.hostId !== value.hostId ||
    existing.hostName !== value.hostName ||
    existing.platform !== value.platform ||
    existing.codexVersion !== value.codexVersion
  )
    await atomicWriteJson(statePaths.host, value);
  return value;
}

async function writeBridgeState(port: number, installation: CodexInstallation): Promise<BridgeState> {
  const host = await hostState();
  const state: BridgeState = {
    port,
    updatedAt: new Date().toISOString(),
    ...host,
    platform: "darwin",
    codexVersion: installation.version,
  };
  await atomicWriteJson(statePaths.bridge, state);
  return state;
}

export function isBridgeStateStale(statePort: unknown, activePort: number | null): boolean {
  const port = Number(statePort);
  return !Number.isInteger(port) || port < 1 || port > 65_535 || activePort == null || port !== activePort;
}

async function removeStaleBridgeState(
  activePort: number | null,
  log?: (message: string) => Promise<void>,
): Promise<boolean> {
  const removed = await removeStaleBridgeStateFile(statePaths.bridge, activePort);
  if (removed && log) await log("Removed stale bridge state.");
  return removed;
}

export async function removeStaleBridgeStateFile(path: string, activePort: number | null): Promise<boolean> {
  const state = await readJson<{ port?: unknown }>(path);
  if (!state) return false;
  if (!isBridgeStateStale(state.port, activePort)) return false;
  await rm(path, { force: true });
  return true;
}

export function buildCodexLaunchSpec(
  installation: Pick<CodexInstallation, "appPath">,
  port: number,
): { command: string; args: string[] } {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`Invalid debugging port: ${port}`);
  return {
    command: "/usr/bin/open",
    args: [
      "-n",
      "-a",
      installation.appPath,
      "--args",
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${port}`,
    ],
  };
}

async function launchCodex(installation: CodexInstallation, port: number): Promise<void> {
  // Launch through LaunchServices so macOS associates TCC/Input Monitoring
  // state with the signed app bundle, while still passing Electron's CDP flags.
  const spec = buildCodexLaunchSpec(installation, port);
  const child = spawn(spec.command, spec.args, { detached: true, stdio: "ignore" });
  child.unref();
}

function isNoSuchProcess(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
}

async function terminateCodex(main: MainProcess): Promise<void> {
  try {
    process.kill(main.pid, "SIGTERM");
  } catch (error) {
    if (isNoSuchProcess(error)) return;
    throw error;
  }
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      process.kill(main.pid, 0);
    } catch (error) {
      if (isNoSuchProcess(error)) return;
      throw error;
    }
    await delay(250);
  }
  throw new Error(`Codex main process ${main.pid} did not exit after SIGTERM; it was not force-killed.`);
}

const delay = (milliseconds: number) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));

async function enableBridge(
  installation: CodexInstallation,
  port: number,
): Promise<{ override: unknown; verification: unknown }> {
  await writeBridgeState(port, installation);
  const override = await applyRuntimeOverride(port, 30_000);
  const verification = await verifyMicroRuntime(port, 30_000);
  await writeBridgeState(port, installation);
  return { override, verification };
}

async function rotateLog(): Promise<void> {
  try {
    if ((await stat(statePaths.watcherLog)).size < LOG_LIMIT_BYTES) return;
  } catch {
    return;
  }
  await rm(`${statePaths.watcherLog}.3`, { force: true });
  for (const [from, to] of [
    [`${statePaths.watcherLog}.2`, `${statePaths.watcherLog}.3`],
    [`${statePaths.watcherLog}.1`, `${statePaths.watcherLog}.2`],
    [statePaths.watcherLog, `${statePaths.watcherLog}.1`],
  ] as const) {
    try {
      await rename(from, to);
    } catch {
      /* A rotation source may not exist. */
    }
  }
}

async function log(message: string): Promise<void> {
  await mkdir(statePaths.root, { recursive: true, mode: 0o700 });
  await rotateLog();
  const file = await open(statePaths.watcherLog, "a", 0o600);
  try {
    await file.write(`${new Date().toISOString()} [${process.pid}] ${message}\n`);
  } finally {
    await file.close();
  }
}

function safeLog(message: string): void {
  void log(message).catch((error) => {
    console.error(`${new Date().toISOString()} [${process.pid}] Watcher logging failed: ${String(error)}`);
  });
}

const LOCK_INITIALIZATION_GRACE_MS = 5_000;
const MAX_PROCESS_ID = 0x7fffffff;

type LockIdentity = { token: string; dev: number; ino: number };

function parseLockPid(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const pid = Number(text);
  return Number.isSafeInteger(pid) && pid > 0 && pid <= MAX_PROCESS_ID ? pid : null;
}

async function readLockPid(lockPath: string): Promise<number | null> {
  const raw = await readFile(join(lockPath, "pid"), "utf8").catch(() => "");
  return parseLockPid(raw);
}

async function probeLockOwner(pid: number): Promise<"live" | "gone"> {
  try {
    process.kill(pid, 0);
    return "live";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "live";
  }
}

async function removeLockIfOwned(lockPath: string, identity: LockIdentity, allowIncomplete: boolean): Promise<void> {
  const current = await stat(lockPath).catch(() => null);
  if (!current || current.dev !== identity.dev || current.ino !== identity.ino) return;
  const token = await readFile(join(lockPath, "owner"), "utf8").catch(() => null);
  if (token === null ? !allowIncomplete : token.trim() !== identity.token) return;
  // A failed initialization may leave the pid file missing or partial; the owner token and inode already prove ownership.
  const pid = allowIncomplete
    ? (parseLockPid(await readFile(join(lockPath, "pid"), "utf8").catch(() => "")) ?? process.pid)
    : await readLockPid(lockPath);
  if (pid !== process.pid) return;
  await rm(lockPath, { recursive: true, force: true });
}

export async function acquirePidLock(lockPath = statePaths.watcherLock): Promise<(() => Promise<void>) | null> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  try {
    await mkdir(lockPath, { mode: 0o700 });
  } catch {
    const observed = await stat(lockPath).catch(() => null);
    if (!observed) return null;
    const owner = await readLockPid(lockPath);
    if (owner === null) {
      if (Date.now() - observed.mtimeMs < LOCK_INITIALIZATION_GRACE_MS) return null;
    } else if ((await probeLockOwner(owner)) === "live") {
      return null;
    }
    const stale = `${lockPath}.stale.${process.pid}.${Date.now()}.${randomUUID()}`;
    try {
      await rename(lockPath, stale);
    } catch {
      return null;
    }
    const moved = await stat(stale).catch(() => null);
    if (!moved || moved.dev !== observed.dev || moved.ino !== observed.ino) {
      await rename(stale, lockPath).catch(() => {});
      return null;
    }
    await rm(stale, { recursive: true, force: true });
    try {
      await mkdir(lockPath, { mode: 0o700 });
    } catch {
      return null;
    }
  }
  const created = await stat(lockPath);
  const identity: LockIdentity = { token: randomUUID(), dev: created.dev, ino: created.ino };
  try {
    await writeFile(join(lockPath, "owner"), `${identity.token}\n`, { mode: 0o600 });
    await writeFile(join(lockPath, "pid"), `${process.pid}\n`, { mode: 0o600 });
  } catch (error) {
    await removeLockIfOwned(lockPath, identity, true).catch(() => {});
    throw error;
  }
  return async () => {
    await removeLockIfOwned(lockPath, identity, false);
  };
}

async function runWatcher(): Promise<number> {
  const release = await acquirePidLock();
  if (!release) {
    await log("A watcher instance is already active; duplicate exiting safely.");
    return 0;
  }
  let released = false;
  const cleanup = async () => {
    if (!released) {
      released = true;
      await release();
    }
  };
  process.once("SIGTERM", () => {
    safeLog("Watcher received SIGTERM.");
    void cleanup().finally(() => process.exit(0));
  });
  process.once("SIGINT", () => {
    safeLog("Watcher received SIGINT.");
    void cleanup().finally(() => process.exit(0));
  });
  process.on("unhandledRejection", (reason) => {
    safeLog(`Unhandled watcher rejection: ${String(reason)}`);
  });

  await log(`Watcher started. token=${process.argv[3] ?? ""}`);
  let policy = resumeWatcherPolicyState(await readJson<WatcherPolicyState>(statePaths.watcherState));
  let enabledSignature = "";
  try {
    while (true) {
      try {
        const installation = await discoverCodexInstallation();
        const main = findMainProcess(installation);
        const port = await healthyDebugPort(main);
        const decision = evaluateWatcherPolicy(policy, {
          now: Date.now(),
          generation: main?.generation ?? null,
          bridgeHealthy: port != null,
        });
        policy = decision.state;
        await atomicWriteJson(statePaths.watcherState, policy);

        if (port != null) {
          const signature = `${main!.generation}:${port}`;
          if (signature !== enabledSignature) {
            const result = await enableBridge(installation, port);
            enabledSignature = signature;
            await log(`Reused healthy loopback bridge on port ${port}: ${JSON.stringify(result.verification)}`);
          }
        } else {
          enabledSignature = "";
          await removeStaleBridgeState(null, log);
          if (decision.action.type === "restart-for-recovery" && main) {
            await log(`Recovering Codex bridge once for generation ${main.generation} (${decision.action.reason}).`);
            await terminateCodex(main);
            const refreshed = await discoverCodexInstallation();
            await launchCodex(refreshed, await chooseLoopbackPort());
          }
        }
      } catch (error) {
        await log(`Watcher iteration failed: ${String(error)}`);
      }
      await delay(POLL_MS);
    }
  } finally {
    await cleanup();
  }
}

export function buildWatcherLaunchScript(
  runtimePath = statePaths.runtime,
  startupToken = "",
  watcherLogPath = statePaths.watcherLog,
): string {
  const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  return `#!/bin/zsh
set -u

runtime=${shellQuote(runtimePath)}
typeset -a candidates
candidates=(/opt/homebrew/bin/node /usr/local/bin/node)
for node_candidate in "$HOME"/.nvm/versions/node/*/bin/node(N); do
  candidates+=("$node_candidate")
done
for app_candidate in /Applications/Codex.app /Applications/ChatGPT.app; do
  candidates+=("$app_candidate/Contents/Resources/cua_node/bin/node")
done
for app_candidate in \${(f)"$(/usr/bin/mdfind 'kMDItemCFBundleIdentifier == "com.openai.codex"' 2>/dev/null)"}; do
  candidates+=("$app_candidate/Contents/Resources/cua_node/bin/node")
done

for node_candidate in "\${candidates[@]}"; do
  [[ -x "$node_candidate" ]] || continue
  node_version=$("$node_candidate" --version 2>/dev/null) || continue
  node_major=\${\${node_version#v}%%.*}
  [[ "$node_major" == <-> && "$node_major" -ge 24 ]] || continue
  exec "$node_candidate" "$runtime" "\${1:-watch}" ${shellQuote(startupToken)}
done

print -r -- "$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ) [launcher] Node.js 24 or newer was not found; watcher did not start." >> ${shellQuote(watcherLogPath)}
exit 78
`;
}

export function buildLaunchAgentPlist(watcherLauncherPath = statePaths.watcherLauncher): string {
  const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>${xml(watcherLauncherPath)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>${xml(statePaths.watcherStderr)}</string>
</dict>
</plist>
`;
}

function builtRuntimeSource(): string {
  const current = resolve(process.argv[1]!);
  if (current.endsWith(".mjs")) return current;
  return resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "release",
    "agent-deck-launcher-macos",
    "agent-deck-macos.mjs",
  );
}

function currentUserId(): number {
  if (typeof process.getuid !== "function")
    throw new Error("A POSIX user ID is required to manage the macOS LaunchAgent.");
  return process.getuid();
}

function stopLaunchAgent(label: string): void {
  const service = `gui/${currentUserId()}/${label}`;
  const stopped = spawnSync("/bin/launchctl", ["bootout", service], { encoding: "utf8" });
  if (stopped.status !== 0) {
    const existing = spawnSync("/bin/launchctl", ["print", service], { encoding: "utf8" });
    if (existing.status === 0) {
      throw new Error("The installed watcher could not be stopped; its runtime was left unchanged.");
    }
  }
}

async function waitForLegacyWatcherExit(lockPath: string): Promise<void> {
  const pid = Number((await readFile(join(lockPath, "pid"), "utf8").catch(() => "")).trim());
  if (!Number.isInteger(pid) || pid <= 0) return;
  const deadline = Date.now() + 15_000;
  // A stale lock may name a reused PID, so only a process still running the old runtime counts.
  while (run("/bin/ps", ["-p", String(pid), "-o", "command="], { allowFailure: true }).includes(LEGACY_RUNTIME_NAME)) {
    if (Date.now() >= deadline) throw new Error(`The old watcher (PID ${pid}) did not exit.`);
    await delay(250);
  }
}

/** Moves the pre-rename directory in one same-volume rename; never merges into existing newer data. */
async function migrateLegacyStateRoot(): Promise<string> {
  const { target, legacy } = stateRoots("darwin");
  if (!(await isDirectory(legacy))) return target;
  await waitForLegacyWatcherExit(join(legacy, "watcher.lock"));
  try {
    // rename(2) keeps every inode, so private files keep their owner and 0600/0700 modes.
    await rename(legacy, target);
    console.log(`Moved Agent Deck data from ${legacy} to ${target}.`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    console.warn(
      `Both ${legacy} and ${target} exist. Agent Deck uses ${target}; ${legacy} was left untouched. ` +
        "Move anything you still need from it by hand, then delete it.",
    );
  }
  return target;
}

async function installLaunchAgent(): Promise<void> {
  const source = builtRuntimeSource();
  if (
    !(await stat(source)
      .then((value) => value.isFile())
      .catch(() => false))
  ) {
    throw new Error("Build the macOS launcher first with `npm run build`.");
  }
  // Preflight outside the state directory: it may still be the legacy one that is moved below.
  const preflightRoot = await mkdtemp(join(tmpdir(), "agent-deck-install-"));
  const temporaryRuntime = join(preflightRoot, "agent-deck-macos.mjs");
  const temporaryLauncher = join(preflightRoot, "watcher-launch.sh");
  const startupToken = randomUUID();
  let oldWatcherStopped = false;
  try {
    await copyFile(source, temporaryRuntime);
    await chmod(temporaryRuntime, 0o700);
    await atomicWrite(temporaryLauncher, buildWatcherLaunchScript(temporaryRuntime), 0o700);
    // Exercise the same Node resolver and bundled runtime used at sign-in before
    // stopping the installed watcher. Self-test never touches Codex or its data.
    run("/bin/zsh", [temporaryLauncher, "self-test"]);
    stopLaunchAgent(LEGACY_AGENT_LABEL);
    oldWatcherStopped = true;
    stopLaunchAgent(AGENT_LABEL);
    await rm(LEGACY_LAUNCH_AGENT_PATH, { force: true });
    statePaths.root = await migrateLegacyStateRoot();
    await mkdir(statePaths.root, { recursive: true, mode: 0o700 });
    await mkdir(dirname(LAUNCH_AGENT_PATH), { recursive: true });
    const stagedRuntime = `${statePaths.runtime}.${process.pid}.tmp.mjs`;
    await copyFile(temporaryRuntime, stagedRuntime);
    await chmod(stagedRuntime, 0o700);
    await rename(stagedRuntime, statePaths.runtime);
    await rm(join(statePaths.root, LEGACY_RUNTIME_NAME), { force: true });
    await atomicWrite(statePaths.watcherLauncher, buildWatcherLaunchScript(statePaths.runtime, startupToken), 0o700);
    await atomicWrite(LAUNCH_AGENT_PATH, buildLaunchAgentPlist(), 0o644);
    await hostState();
    run("/bin/launchctl", ["bootstrap", `gui/${currentUserId()}`, LAUNCH_AGENT_PATH]);
    const service = `gui/${currentUserId()}/${AGENT_LABEL}`;
    const deadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < deadline) {
      const status = run("/bin/launchctl", ["print", service], { allowFailure: true });
      const pid = Number(status.match(/\bpid = (\d+)/)?.[1]);
      const lockPid = Number((await readFile(join(statePaths.watcherLock, "pid"), "utf8").catch(() => "")).trim());
      const logText = await readFile(statePaths.watcherLog, "utf8").catch(() => "");
      if (
        pid > 0 &&
        pid === lockPid &&
        /\bstate = running\b/.test(status) &&
        logText.includes(`[${pid}] Watcher started. token=${startupToken}`)
      ) {
        ready = true;
        break;
      }
      await delay(250);
    }
    if (!ready) throw new Error("The new watcher did not acquire its lock and confirm startup.");
    console.log(`LaunchAgent installed and watcher running: ${LAUNCH_AGENT_PATH}`);
    console.log("An already-running normal Codex session is recorded and left untouched.");
  } catch (error) {
    if (oldWatcherStopped) {
      throw new Error(
        `Watcher update partially failed after stopping the old service; the old remote listener was not restored. ${String(error)}`,
      );
    }
    throw error;
  } finally {
    await rm(preflightRoot, { recursive: true, force: true });
  }
}

async function uninstallLaunchAgent(): Promise<void> {
  for (const plist of [LAUNCH_AGENT_PATH, LEGACY_LAUNCH_AGENT_PATH]) {
    run("/bin/launchctl", ["bootout", `gui/${currentUserId()}`, plist], { allowFailure: true });
    await rm(plist, { force: true });
  }
  for (const path of [
    statePaths.runtime,
    join(statePaths.root, LEGACY_RUNTIME_NAME),
    statePaths.watcherLauncher,
    statePaths.bridge,
    statePaths.watcherState,
    statePaths.watcherLog,
    `${statePaths.watcherLog}.1`,
    `${statePaths.watcherLog}.2`,
    `${statePaths.watcherLog}.3`,
    statePaths.watcherStderr,
  ]) {
    await rm(path, { force: true });
  }
  await rm(statePaths.watcherLock, { recursive: true, force: true });
  console.log("Agent Deck LaunchAgent removed. host.json and the icons directory were preserved.");
}

async function dryRun(): Promise<void> {
  const installation = await discoverCodexInstallation();
  const main = findMainProcess(installation);
  const port = await healthyDebugPort(main);
  const staleState = await readJson<{ port?: unknown }>(statePaths.bridge);
  console.log(`Codex app: ${installation.appPath}`);
  console.log(`Bundle ID: ${installation.bundleId}`);
  console.log(`Version: ${installation.version} (${installation.buildVersion})`);
  console.log(`Executable: ${installation.executablePath}`);
  console.log(`Main process: ${main ? `${main.pid} (${main.generation})` : "not running"}`);
  console.log(`Reusable loopback bridge: ${port ?? "none"}`);
  console.log(`Bridge state file: ${staleState ? "present (not modified in dry-run)" : "absent"}`);
  if (main && !port) console.log("Action: a real restart would be required; dry-run left Codex untouched.");
  else if (!main) console.log("Action: start Codex with a random loopback port.");
  else console.log("Action: reuse the current bridge and apply the runtime override.");
}

async function startOnce(allowRestart: boolean): Promise<number> {
  let installation = await discoverCodexInstallation();
  const main = findMainProcess(installation);
  let port = await healthyDebugPort(main);
  if (main && !port && !allowRestart) {
    console.error("Codex is already running without a reusable loopback bridge.");
    console.error(
      "A restart requires explicit permission. Re-run with --restart only after saving unsent composer text.",
    );
    return 2;
  }
  if (main && !port) {
    await terminateCodex(main);
    installation = await discoverCodexInstallation();
  }
  if (!port) {
    port = await chooseLoopbackPort();
    await launchCodex(installation, port);
  }
  const result = await enableBridge(installation, port);
  console.log(`Agent Deck ready on 127.0.0.1:${port}.`);
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

async function selfTest(): Promise<void> {
  let state = createWatcherPolicyState(0);
  let result = evaluateWatcherPolicy(state, { now: 0, generation: "A", bridgeHealthy: false });
  assert.equal(result.action.type, "preserve-initial-session", "initial existing session remains untouched");
  state = result.state;
  result = evaluateWatcherPolicy(state, { now: 10_000, generation: "A", bridgeHealthy: false });
  assert.equal(result.action.type, "preserve-initial-session", "same initial process is never restarted");

  result = evaluateWatcherPolicy(state, { now: 10_001, generation: "B", bridgeHealthy: false });
  assert.equal(result.action.type, "wait", "a new process must remain stable before recovery");
  state = result.state;
  result = evaluateWatcherPolicy(state, { now: 30_001, generation: "B", bridgeHealthy: false });
  assert.equal(result.action.type, "restart-for-recovery", "a stable new process can be recovered once");
  state = result.state;
  result = evaluateWatcherPolicy(state, { now: 61_000, generation: "C", bridgeHealthy: false });
  assert.equal(result.action.type, "wait", "the global circuit breaker blocks a new-generation restart loop");

  state = createWatcherPolicyState(0);
  result = evaluateWatcherPolicy(state, { now: 0, generation: null, bridgeHealthy: false });
  state = result.state;
  result = evaluateWatcherPolicy(state, { now: 8_000, generation: null, bridgeHealthy: false });
  assert.equal(result.action.type, "wait", "the watcher never launches Codex while it is closed");

  state = createWatcherPolicyState(0);
  result = evaluateWatcherPolicy(state, { now: 0, generation: "A", bridgeHealthy: true });
  state = result.state;
  result = evaluateWatcherPolicy(state, { now: 10_000, generation: "B", bridgeHealthy: false });
  assert.equal(result.action.type, "wait", "a replacement process must remain stable before recovery");
  state = result.state;
  result = evaluateWatcherPolicy(state, { now: 30_000, generation: "B", bridgeHealthy: false });
  assert.equal(
    result.action.type,
    "restart-for-recovery",
    "a previous healthy bridge recovers after a stable replacement",
  );

  state = createWatcherPolicyState(0);
  result = evaluateWatcherPolicy(state, { now: 0, generation: null, bridgeHealthy: false });
  state = result.state;
  result = evaluateWatcherPolicy(state, { now: 2_000, generation: "RACE", bridgeHealthy: false });
  assert.equal(
    result.action.type,
    "preserve-initial-session",
    "LaunchAgent startup race preserves the first normal session",
  );

  const temporaryRoot = await mkdtemp(join(tmpdir(), "agent-deck-self-test-"));
  const lockPath = join(temporaryRoot, "watcher.lock");
  const firstLock = await acquirePidLock(lockPath);
  assert.ok(firstLock, "the first watcher acquires its PID lock");
  assert.equal(await acquirePidLock(lockPath), null, "a duplicate watcher exits safely");
  await firstLock();
  const reclaimedLock = await acquirePidLock(lockPath);
  assert.ok(reclaimedLock, "the lock is available after clean shutdown");
  await reclaimedLock();

  const staleStatePath = join(temporaryRoot, "codex-micro-bridge.json");
  await writeFile(staleStatePath, `${JSON.stringify({ port: 70_000 })}\n`);
  assert.equal(await removeStaleBridgeStateFile(staleStatePath, null), true, "stale port state is removed");
  assert.equal(
    await stat(staleStatePath)
      .then(() => true)
      .catch(() => false),
    false,
    "stale state file no longer exists",
  );
  await rm(temporaryRoot, { recursive: true, force: true });

  assert.equal(isBridgeStateStale(70_000, null), true, "stale/invalid port state is rejected");
  assert.equal(isBridgeStateStale(43123, 43123), false, "the active bridge state is retained");
  console.log(
    "macOS self-test passed: safe recovery, circuit-breaker, race, stale-state, and single-instance scenarios.",
  );
}

async function main(): Promise<number> {
  const command = process.argv[2] ?? "start";
  if (command === "--dry-run" || command === "dry-run") {
    await dryRun();
    return 0;
  }
  if (command === "--self-test" || command === "self-test") {
    await selfTest();
    return 0;
  }
  if (command === "--print-launch-agent" || command === "print-launch-agent") {
    process.stdout.write(buildLaunchAgentPlist());
    return 0;
  }
  if (command === "install") {
    await installLaunchAgent();
    return 0;
  }
  if (command === "uninstall") {
    await uninstallLaunchAgent();
    return 0;
  }
  if (command === "watch") return await runWatcher();
  if (command === "start") return await startOnce(process.argv.includes("--restart"));
  if (command === "--restart") return await startOnce(true);
  throw new Error(
    "Usage: start-agent-deck.sh [start [--restart]|dry-run|self-test|install|uninstall|watch|print-launch-agent]",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`Agent Deck: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
