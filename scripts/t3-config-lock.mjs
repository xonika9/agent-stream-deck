import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const LOCK_TIMEOUT_MS = 30000;
const LOCK_FILE_NAME = "t3code-connect.lock";
const LOCK_HELPER = `import errno, fcntl, os, stat, sys, time
path = sys.argv[1]
expected_uid = int(sys.argv[2])
pid = sys.argv[3]
flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
try:
    fd = os.open(path, flags, 0o600)
except OSError as error:
    if error.errno in (errno.ELOOP, errno.EISDIR, errno.ENXIO, errno.ENOTDIR):
        os.write(2, b"unsafe\\n")
        sys.exit(3)
    raise
try:
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != expected_uid or (info.st_mode & 0o077) != 0:
        os.write(2, b"unsafe\\n")
        sys.exit(3)
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError as error:
            if error.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EACCES):
                sys.exit(4)
            time.sleep(0.025)
    os.ftruncate(fd, 0)
    os.lseek(fd, 0, os.SEEK_SET)
    os.write(fd, ('{"pid":' + pid + '}\\n').encode('ascii'))
    os.write(1, b"LOCKED\\n")
    try:
        while os.read(0, 4096):
            pass
    except OSError:
        pass
    try:
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, os.SEEK_SET)
    except OSError:
        pass
finally:
    os.close(fd)
`;

// Mirrors agentDeckStateRoot("darwin") in src/runtime/paths.ts (plain Node script cannot import TS).
export function t3StateRoot() {
  const parent = join(homedir(), "Library", "Application Support");
  const target = join(parent, "AgentDeck");
  const legacy = join(parent, "CodexDeck");
  return !existsSync(target) && existsSync(legacy) ? legacy : target;
}

function unsafeLockError() {
  return new Error("Unsafe T3 connection lock");
}

async function stopHelper(child, immediate) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.stdin?.on("error", () => {});
  if (immediate) {
    child.kill("SIGTERM");
  } else {
    child.stdin?.end();
    const timer = setTimeout(() => child.kill("SIGTERM"), 1000);
    timer.unref?.();
    await exited;
    clearTimeout(timer);
    return;
  }
  await exited;
}

async function acquireLock(path, timeoutMs) {
  let handle;
  try {
    handle = await open(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
  } catch (error) {
    if (error?.code === "ELOOP" || error?.code === "EISDIR" || error?.code === "ENXIO" || error?.code === "ENOTDIR") {
      throw unsafeLockError();
    }
    throw error;
  }
  let child;
  try {
    const info = await handle.stat();
    const uid = process.getuid();
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o077) !== 0) throw unsafeLockError();
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  await handle.close().catch(() => {});
  const uid = process.getuid();
  try {
    child = execFile(
      "python3",
      ["-c", LOCK_HELPER, path, String(uid), String(process.pid)],
      { encoding: "utf8", maxBuffer: 64 * 1024 },
      () => {},
    );
    child.stdin?.on("error", () => {});
    await new Promise((resolve, reject) => {
      let settled = false;
      child.once("spawn", () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
    });
  } catch (error) {
    if (child) await stopHelper(child, true).catch(() => {});
    throw error;
  }

  const outcome = await new Promise((resolve, reject) => {
    let output = "";
    let settled = false;
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish("busy"), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("LOCKED\n")) finish("locked");
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", () => {});
    child.once("error", (error) => finish(undefined, error));
    const handleExit = (code) => {
      if (output.includes("LOCKED\n")) return;
      if (code === 3) finish("unsafe");
      else finish(undefined, new Error(`T3 connection lock helper failed${code === null ? "" : ` (${code})`}`));
    };
    child.once("exit", handleExit);
    if (child.exitCode !== null || child.signalCode !== null) handleExit(child.exitCode);
  });

  if (outcome === "locked") return child;
  await stopHelper(child, true).catch(() => {});
  if (outcome === "busy") throw new Error("T3 connection is locked");
  throw unsafeLockError();
}

export async function withT3ConfigLock(update, options = {}) {
  if (process.platform !== "darwin") throw new Error("T3 connection requires macOS");
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new RangeError("Invalid T3 connection lock timeout");
  const root = t3StateRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, LOCK_FILE_NAME);
  const child = await acquireLock(path, timeoutMs);
  try {
    return await update();
  } finally {
    await stopHelper(child, false).catch(() => {});
  }
}
