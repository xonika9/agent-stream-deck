import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, realpathSync, type Stats } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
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
import { fileURLToPath } from "node:url";
import { applyRuntimeOverride, fetchDiscoveryJson, hasLoopbackDebugAddress, verifyMicroRuntime } from "#codex";
import { agentDeckStateRoot, stateRoots } from "../../src/runtime/paths.js";
import {
  createWatcherPolicyState,
  evaluateWatcherPolicy,
  resumeWatcherPolicyState,
  type WatcherPolicyState,
} from "./watcher-policy.js";

const CODEX_BUNDLE_ID = "com.openai.codex";
const OPENAI_CODESIGN_REQUIREMENT = '=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"';
const AGENT_LABEL = "com.xonika9.agent-deck.watcher";
const LEGACY_AGENT_LABEL = "com.simeo.codex-deck.watcher";
const RUNTIME_NAME = "agent-deck-macos.mjs";
const LEGACY_RUNTIME_NAME = "codex-deck-macos.mjs";
const LAUNCH_AGENTS_ROOT = join(homedir(), "Library", "LaunchAgents");
const LAUNCH_AGENT_PATH = join(LAUNCH_AGENTS_ROOT, `${AGENT_LABEL}.plist`);
const LEGACY_LAUNCH_AGENT_PATH = join(LAUNCH_AGENTS_ROOT, `${LEGACY_AGENT_LABEL}.plist`);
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
    return join(this.root, RUNTIME_NAME);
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
// Verifying the real 1.5 GB bundle takes 1-2 s with a warm cache, so the metadata timeout is too short.
const CODESIGN_TIMEOUT_MS = 20_000;
// A bundle that is still being copied fails verification with its final Info.plist already in place.
const REJECTED_SIGNATURE_RETRY_MS = 60_000;
const OPEN_TIMEOUT_MS = 15_000;
const RELAUNCH_WINDOW_MS = 60_000;
const RELAUNCH_ATTEMPTS = 3;

type CodexInstallation = {
  appPath: string;
  bundleId: string;
  version: string;
  buildVersion: string;
  executablePath: string;
};

const installationMetadata = new Map<
  string,
  { fingerprint: string; installation: CodexInstallation | null; retryAt?: number }
>();

function plistFingerprint(value: Stats): string {
  return [value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs].join(":");
}

type MainProcess = {
  pid: number;
  ppid: number;
  startedAt: string;
  command: string;
  generation: string;
};

const HOST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOST_CODEX_VERSION_LIMIT = 64;

type HostState = { hostId: string; hostName: string; platform: "darwin"; codexVersion?: string };
type BridgeState = HostState & {
  port: number;
  updatedAt: string;
  codexVersion: string;
};

function run(
  command: string,
  args: string[],
  options: { allowFailure?: boolean; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): string {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
    ...(options.env === undefined ? {} : { env: options.env }),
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

function hasOpenAiSignature(appPath: string): boolean {
  const result = spawnSync("/usr/bin/codesign", ["--verify", "--strict", "-R", OPENAI_CODESIGN_REQUIREMENT, appPath], {
    encoding: "utf8",
    timeout: CODESIGN_TIMEOUT_MS,
  });
  // A timeout or spawn failure says nothing about the signature: reject now, but do not cache the verdict.
  if (result.error || result.status === null) throw new Error(`Could not verify the signature of ${appPath}.`);
  return result.status === 0;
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
    env: { ...process.env, LC_ALL: "C" },
  });
  const rows = parseProcessRows(output);
  if (rows.length === 0) throw new Error("The process listing was empty or unreadable.");
  return rows;
}

function processRowByPid(pid: number): ProcessRow | null {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "pid=,ppid=,lstart=,command="], {
    encoding: "utf8",
    timeout: PROCESS_LISTING_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: "C" },
  });
  if (result.error != null) throw result.error;
  if (result.status !== 0) {
    // On macOS, `/bin/ps -p <pid>` exits 1 with empty stderr when the process no longer exists.
    if (result.status === 1 && !(result.stderr || "").trim()) return null;
    const detail = (result.stderr || result.stdout || `/bin/ps exited ${result.status}`).trim();
    throw new Error(detail);
  }
  if (typeof result.stdout !== "string") throw new Error("/bin/ps produced no output.");
  return parseProcessRows(result.stdout.trim()).find((row) => row.pid === pid) ?? null;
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
    let retryAt: number | undefined;
    if (cached?.fingerprint === fingerprint && Date.now() < (cached.retryAt ?? Infinity)) {
      installation = cached.installation;
      retryAt = cached.retryAt;
    } else {
      const bundleId = plistValue(infoPath, "CFBundleIdentifier");
      installation = null;
      if (bundleId === CODEX_BUNDLE_ID && !hasOpenAiSignature(appPath)) {
        retryAt = Date.now() + REJECTED_SIGNATURE_RETRY_MS;
      } else if (bundleId === CODEX_BUNDLE_ID) {
        const executableName = plistValue(infoPath, "CFBundleExecutable");
        installation = {
          appPath,
          bundleId,
          version: plistValue(infoPath, "CFBundleShortVersionString"),
          buildVersion: plistValue(infoPath, "CFBundleVersion"),
          executablePath: join(appPath, "Contents", "MacOS", executableName),
        };
      }
    }
    if (installation && !(await stat(installation.executablePath)).isFile()) {
      throw new Error(`Codex executable is not a file: ${installation.executablePath}`);
    }
    if (fingerprint !== plistFingerprint(await stat(infoPath))) {
      installationMetadata.delete(appPath);
      return null;
    }
    installationMetadata.set(appPath, { fingerprint, installation, retryAt });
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
    } catch {}
  }
  return found;
}

type ProcessRow = ReturnType<typeof parseProcessRows>[number];

async function discoverCodexInstallationWithProcesses(existingRows?: ProcessRow[]): Promise<{
  installation: CodexInstallation;
  rows: ProcessRow[];
}> {
  if (platform() !== "darwin") throw new Error("The macOS launcher only runs on macOS.");
  const candidates: string[] = [];
  if (process.env.CODEX_DECK_APP_PATH) candidates.push(resolve(process.env.CODEX_DECK_APP_PATH));

  // One process snapshot supplies both candidate discovery and running priority for this iteration.
  const rows = existingRows ?? processRows();
  for (const row of rows) {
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

  const runningPaths = new Set(rows.filter((row) => row.ppid === 1).map((row) => appPathFromExecutable(row.command)));
  installations.sort((left, right) => {
    const running = Number(runningPaths.has(right.appPath)) - Number(runningPaths.has(left.appPath));
    return running || right.version.localeCompare(left.version, undefined, { numeric: true });
  });
  return { installation: installations[0]!, rows };
}

export async function discoverCodexInstallation(): Promise<CodexInstallation> {
  return (await discoverCodexInstallationWithProcesses()).installation;
}

// Relaunch the bundle that was just stopped; rediscovery could rank a different installation first.
async function installationAfterStop(stopped: CodexInstallation): Promise<CodexInstallation> {
  // Drop any cached metadata verdict so a bundle modified or mid-update during recovery is checked fresh.
  installationMetadata.delete(stopped.appPath);
  return (await installationFromApp(stopped.appPath)) ?? (await discoverCodexInstallation());
}

function findMainProcess(installation: CodexInstallation, rows = processRows()): MainProcess | null {
  const row = rows.find(
    (candidate) =>
      candidate.ppid === 1 &&
      (candidate.command === installation.executablePath ||
        candidate.command.startsWith(`${installation.executablePath} `)),
  );
  if (!row) return null;
  return {
    ...row,
    generation: `${row.pid}:${row.startedAt}:${installation.executablePath}`,
  };
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

export function parseDebugPort(command: string): number | null {
  const port = Number(command.match(/(?:^|\s)--remote-debugging-port(?:=|\s+)(\d+)(?:\s|$)/)?.[1]);
  return isValidPort(port) ? port : null;
}

export { hasLoopbackDebugAddress };

async function healthyDebugPort(main: MainProcess | null): Promise<number | null> {
  if (!main || !hasLoopbackDebugAddress(main.command)) return null;
  const port = parseDebugPort(main.command);
  if (!port) return null;
  try {
    await fetchDiscoveryJson(`http://127.0.0.1:${port}/json/version`, AbortSignal.timeout(750));
    const targets = await fetchDiscoveryJson<Array<{ type?: string; url?: string }>>(
      `http://127.0.0.1:${port}/json/list`,
      AbortSignal.timeout(750),
    );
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

async function writeBridgeState(port: number, installation: CodexInstallation): Promise<void> {
  const host = await hostState();
  const state: BridgeState = {
    ...host,
    port,
    updatedAt: new Date().toISOString(),
    codexVersion: installation.version,
  };
  await atomicWriteJson(statePaths.bridge, state);
}

export function isBridgeStateStale(statePort: unknown, activePort: number | null): boolean {
  const port = Number(statePort);
  return !isValidPort(port) || activePort == null || port !== activePort;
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
  if (!isValidPort(port)) throw new Error(`Invalid debugging port: ${port}`);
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
  // Always re-verify the full bundle signature immediately before launch, independent of Info.plist caching.
  if (!hasOpenAiSignature(installation.appPath)) {
    installationMetadata.delete(installation.appPath);
    throw new Error(`Codex app at ${installation.appPath} failed OpenAI signature verification.`);
  }
  // Launch through LaunchServices so macOS associates TCC/Input Monitoring
  // state with the signed app bundle, while still passing Electron's CDP flags.
  const spec = buildCodexLaunchSpec(installation, port);
  // `open` hands the app to LaunchServices and exits; its status is the only report of a failed launch.
  await new Promise<void>((resolveLaunch, reject) => {
    const child = spawn(spec.command, spec.args, { detached: true, stdio: "ignore" });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${spec.command} did not exit within ${OPEN_TIMEOUT_MS} ms.`));
    }, OPEN_TIMEOUT_MS);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolveLaunch();
      else reject(new Error(`${spec.command} failed to launch Codex (${signal ?? `exit ${code}`}).`));
    });
  });
}

function isNoSuchProcess(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
}

async function terminateCodex(main: MainProcess, onSignalSent?: () => void): Promise<void> {
  try {
    process.kill(main.pid, "SIGTERM");
  } catch (error) {
    if (isNoSuchProcess(error)) return;
    throw error;
  }
  onSignalSent?.();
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
    const info = await lstat(statePaths.watcherLog);
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (!info.isFile() || (uid !== undefined && info.uid !== uid) || info.size < LOG_LIMIT_BYTES) return;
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
    } catch {}
  }
}

async function log(message: string): Promise<void> {
  await mkdir(statePaths.root, { recursive: true, mode: 0o700 });
  await rotateLog();
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(
      statePaths.watcherLog,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOOP" || code === "ENXIO" || code === "EISDIR" || code === "EOPNOTSUPP") {
      console.error(`${new Date().toISOString()} [${process.pid}] Refusing to write to unsafe watcher log: ${code}`);
      return;
    }
    throw error;
  }
  try {
    const info = await file.stat();
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (!info.isFile() || (uid !== undefined && info.uid !== uid)) {
      console.error(`${new Date().toISOString()} [${process.pid}] Refusing to write to unsafe watcher log.`);
      return;
    }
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
const LOCK_OWNER_START_TOLERANCE_MS = 2_000;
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

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isNoSuchProcess(error);
  }
}

// A process that started after the lock was created cannot be its owner: the PID was reused.
// Missing or unparseable output keeps the owner live.
function startedAfterLock(pid: number, lockMtimeMs: number): boolean {
  const startedMs = Date.parse(
    run("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      allowFailure: true,
      timeoutMs: PROCESS_LISTING_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: "C" },
    }),
  );
  return Number.isFinite(startedMs) && startedMs > lockMtimeMs + LOCK_OWNER_START_TOLERANCE_MS;
}

async function removeLockIfOwned(lockPath: string, identity: LockIdentity, allowIncomplete: boolean): Promise<void> {
  const current = await stat(lockPath).catch(() => null);
  if (!current || current.dev !== identity.dev || current.ino !== identity.ino) return;
  const token = await readFile(join(lockPath, "owner"), "utf8").catch(() => null);
  if (token === null ? !allowIncomplete : token.trim() !== identity.token) return;
  const pid = (await readLockPid(lockPath)) ?? (allowIncomplete ? process.pid : null);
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
    } else if (isProcessAlive(owner) && !startedAfterLock(owner, observed.mtimeMs)) {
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

type PendingRelaunch = {
  installation: CodexInstallation;
  generation: string;
  attempts: number;
  deadline: number;
};

// Finishes a restart the watcher began. Returns what is still pending, or null once launched or abandoned.
async function continueRelaunch(pending: PendingRelaunch): Promise<PendingRelaunch | null> {
  if (Date.now() >= pending.deadline) {
    await log("Gave up relaunching Codex: the recovery window expired.");
    return null;
  }
  const attempts = pending.attempts + 1;
  try {
    const installation = await installationAfterStop(pending.installation);
    await launchCodex(installation, await chooseLoopbackPort());
    // `open` succeeded; a second launch before the new process is listed would start a duplicate instance.
    return null;
  } catch (error) {
    const exhausted = attempts >= RELAUNCH_ATTEMPTS;
    await log(`Codex relaunch attempt ${attempts} failed${exhausted ? "; no attempts left" : ""}: ${String(error)}`);
    return exhausted ? null : { ...pending, attempts };
  }
}

type WatcherObservationCache = {
  installation: CodexInstallation | null;
  main: MainProcess | null;
};

// Reuse the discovered bundle across steady ticks so the 1 s loop avoids repeating
// Spotlight queries and Applications scans until the running process generation changes.
async function observeWatcherTarget(
  cache: WatcherObservationCache,
): Promise<{ installation: CodexInstallation; main: MainProcess | null }> {
  if (cache.installation && cache.main) {
    const row = processRowByPid(cache.main.pid);
    if (row && row.ppid === 1 && row.startedAt === cache.main.startedAt && row.command === cache.main.command) {
      return { installation: cache.installation, main: cache.main };
    }
    cache.installation = null;
    cache.main = null;
  }

  if (cache.installation) {
    const rows = processRows();
    const cachedMain = findMainProcess(cache.installation, rows);
    if (cachedMain) {
      const fresh = await installationFromApp(cache.installation.appPath);
      const freshMain = fresh ? findMainProcess(fresh, rows) : null;
      if (fresh && freshMain) {
        cache.installation = fresh;
        cache.main = freshMain;
        return { installation: fresh, main: freshMain };
      }
      cache.installation = null;
      cache.main = null;
      const discovered = await discoverCodexInstallationWithProcesses(rows);
      const main = findMainProcess(discovered.installation, discovered.rows);
      cache.installation = discovered.installation;
      cache.main = main;
      return { installation: discovered.installation, main };
    }

    const seenApps = new Set<string>([cache.installation.appPath]);
    for (const row of rows) {
      if (row.ppid !== 1) continue;
      const appPath = appPathFromExecutable(row.command);
      if (!appPath || seenApps.has(appPath)) continue;
      seenApps.add(appPath);
      const candidate = await installationFromApp(appPath);
      const candidateMain = candidate ? findMainProcess(candidate, rows) : null;
      if (candidate && candidateMain) {
        cache.installation = candidate;
        cache.main = candidateMain;
        return { installation: candidate, main: candidateMain };
      }
    }
    return { installation: cache.installation, main: null };
  }

  const discovered = await discoverCodexInstallationWithProcesses();
  const main = findMainProcess(discovered.installation, discovered.rows);
  cache.installation = discovered.installation;
  cache.main = main;
  return { installation: discovered.installation, main };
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
  let lastWrittenPolicyJson = "";
  let enabledSignature = "";
  let pendingRelaunch = null as PendingRelaunch | null;
  const observationCache: WatcherObservationCache = { installation: null, main: null };
  try {
    while (true) {
      try {
        const { installation, main } = await observeWatcherTarget(observationCache);
        // The process that got SIGTERM may outlive the wait for its exit; only another one ends the restart.
        if (main && main.generation !== pendingRelaunch?.generation) pendingRelaunch = null;
        const port = await healthyDebugPort(main);
        const decision = evaluateWatcherPolicy(policy, {
          now: Date.now(),
          generation: main?.generation ?? null,
          bridgeHealthy: port != null,
        });
        policy = decision.state;
        const policyJson = JSON.stringify(policy);
        if (policyJson !== lastWrittenPolicyJson) {
          await atomicWriteJson(statePaths.watcherState, policy);
          lastWrittenPolicyJson = policyJson;
        }

        if (port != null) {
          const signature = `${main!.generation}:${port}`;
          if (signature !== enabledSignature) {
            const result = await enableBridge(installation, port);
            enabledSignature = signature;
            await log(`Reused healthy loopback bridge on port ${port}: ${JSON.stringify(result.verification)}`);
          }
        } else {
          enabledSignature = "";
          if (await removeStaleBridgeStateFile(statePaths.bridge, null)) await log("Removed stale bridge state.");
          if (decision.action.type === "restart-for-recovery" && main) {
            await log(`Recovering Codex bridge once for generation ${main.generation} (${decision.action.reason}).`);
            const nextRelaunch: PendingRelaunch = {
              installation,
              generation: main.generation,
              attempts: 0,
              deadline: Date.now() + RELAUNCH_WINDOW_MS,
            };
            observationCache.installation = null;
            observationCache.main = null;
            await terminateCodex(main, () => {
              pendingRelaunch = nextRelaunch;
            });
            if (pendingRelaunch) pendingRelaunch = await continueRelaunch(pendingRelaunch);
          } else if (!main && pendingRelaunch) {
            pendingRelaunch = await continueRelaunch(pendingRelaunch);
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
runtime_command=\${1:-watch}

start_with() {
  local node_candidate=$1 node_version node_major
  [[ -x "$node_candidate" ]] || return
  node_version=$("$node_candidate" --version 2>/dev/null) || return
  node_major=\${\${node_version#v}%%.*}
  [[ "$node_major" == <-> && "$node_major" -ge 24 ]] || return
  exec "$node_candidate" "$runtime" "$runtime_command" ${shellQuote(startupToken)}
}

for node_candidate in /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node(N); do
  start_with "$node_candidate"
done
for app_candidate in /Applications/Codex.app /Applications/ChatGPT.app; do
  start_with "$app_candidate/Contents/Resources/cua_node/bin/node"
done
# Any bundle can claim this identifier, so run Node only from one signed by OpenAI. Checking a real app takes
# seconds, so it happens only when every location above failed.
for app_candidate in \${(f)"$(/usr/bin/mdfind 'kMDItemCFBundleIdentifier == "com.openai.codex"' 2>/dev/null)"}; do
  /usr/bin/codesign --verify --strict -R ${shellQuote(OPENAI_CODESIGN_REQUIREMENT)} "$app_candidate" >/dev/null 2>&1 || continue
  start_with "$app_candidate/Contents/Resources/cua_node/bin/node"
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
    RUNTIME_NAME,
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

async function waitForWatcherExit(lockPath: string, runtimeName: string): Promise<void> {
  const pid = await readLockPid(lockPath);
  if (pid === null || pid === process.pid) return;
  const deadline = Date.now() + 15_000;
  while (
    run("/bin/ps", ["-p", String(pid), "-o", "command="], {
      allowFailure: true,
      timeoutMs: PROCESS_LISTING_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: "C" },
    }).includes(runtimeName)
  ) {
    if (Date.now() >= deadline) throw new Error(`The old watcher (PID ${pid}) did not exit.`);
    await delay(250);
  }
}

// A T3 connect command holds this lock while it pairs and writes t3code.json into the directory about to move.
async function waitForT3ConnectExit(lockPath: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (true) {
    const pid = (await readJson<{ pid?: unknown }>(lockPath))?.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PROCESS_ID) return;
    if (!isProcessAlive(pid)) return;
    if (Date.now() >= deadline) {
      throw new Error(`The T3 Code connect command (PID ${pid}) did not exit.`);
    }
    await delay(250);
  }
}

async function migrateLegacyStateRoot(): Promise<string> {
  const { target, legacy } = stateRoots("darwin");
  if (!(await isDirectory(legacy))) return target;
  await waitForWatcherExit(join(legacy, "watcher.lock"), LEGACY_RUNTIME_NAME);
  await waitForT3ConnectExit(join(legacy, "t3code-connect.lock"));
  try {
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

async function stageRuntime(sourcePath: string, destinationPath: string): Promise<void> {
  const contents = await readFile(sourcePath);
  const staged = `${destinationPath}.${process.pid}.${randomUUID()}.tmp.mjs`;
  const file = await open(
    staged,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o700,
  );
  let openHandle = true;
  try {
    await file.writeFile(contents);
    await file.chmod(0o700);
    await file.sync();
    openHandle = false;
    await file.close();
    await rename(staged, destinationPath);
  } catch (error) {
    if (openHandle) await file.close().catch(() => {});
    await rm(staged, { force: true }).catch(() => {});
    throw error;
  }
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
  const preflightRoot = await mkdtemp(join(tmpdir(), "agent-deck-install-"));
  const temporaryRuntime = join(preflightRoot, RUNTIME_NAME);
  const temporaryLauncher = join(preflightRoot, "watcher-launch.sh");
  const startupToken = randomUUID();
  let oldWatcherStopped = false;
  try {
    await copyFile(source, temporaryRuntime);
    await chmod(temporaryRuntime, 0o700);
    await atomicWrite(temporaryLauncher, buildWatcherLaunchScript(temporaryRuntime), 0o700);
    run("/bin/zsh", [temporaryLauncher, "self-test"]);
    stopLaunchAgent(LEGACY_AGENT_LABEL);
    oldWatcherStopped = true;
    stopLaunchAgent(AGENT_LABEL);
    await waitForWatcherExit(statePaths.watcherLock, RUNTIME_NAME);
    await rm(LEGACY_LAUNCH_AGENT_PATH, { force: true });
    statePaths.root = await migrateLegacyStateRoot();
    await mkdir(statePaths.root, { recursive: true, mode: 0o700 });
    await mkdir(dirname(LAUNCH_AGENT_PATH), { recursive: true });
    await stageRuntime(temporaryRuntime, statePaths.runtime);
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
  const { installation, rows } = await discoverCodexInstallationWithProcesses();
  const main = findMainProcess(installation, rows);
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
  let { installation, rows } = await discoverCodexInstallationWithProcesses();
  const main = findMainProcess(installation, rows);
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
    installation = await installationAfterStop(installation);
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

function realpathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

if (process.argv[1] && realpathOrResolve(process.argv[1]) === realpathOrResolve(fileURLToPath(import.meta.url))) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`Agent Deck: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
