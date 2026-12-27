import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const LOCK_TIMEOUT_MS = 30000;
const LOCK_HELPER_GRACE_MS = 1000;
const LOCK_POLL_MS = 25;
const LOCK_FILE_NAME = "t3code-connect.lock";
const LOCK_FILE_LIMIT = 1024;
// Darwin's O_EXLOCK (not exposed on fs.constants) takes an exclusive flock(2) for the open file description.
const LOCK_EXLOCK = 0x20;
const LOCK_OPEN_FLAGS =
  constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | LOCK_EXLOCK;
const LOCK_HELPER = `import errno, json, os, re, select, stat, sys, time

path = sys.argv[1]
expected_uid = int(sys.argv[2])
parent_pid = int(sys.argv[3])
deadline = time.monotonic() + int(sys.argv[4]) / 1000.0
token = sys.argv[5]

if re.fullmatch(r"[0-9a-f]{32}", token) is None:
    sys.exit(4)


def unsafe():
    os.write(2, b"unsafe\\n")
    sys.exit(3)


def wait_for_go():
    buf = b""
    while b"\\n" not in buf:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            sys.exit(2)
        try:
            ready, _, _ = select.select([0], [], [], min(0.025, remaining))
        except (OSError, ValueError):
            sys.exit(2)
        if not ready:
            continue
        try:
            chunk = os.read(0, 4096)
        except OSError:
            sys.exit(2)
        if len(chunk) == 0:
            sys.exit(2)
        buf += chunk
        if len(buf) > 4096:
            sys.exit(4)
    line, _, _ = buf.partition(b"\\n")
    try:
        parts = line.decode("ascii").split()
        if len(parts) != 4 or parts[0] != "GO":
            sys.exit(4)
        remaining_ms = int(parts[1])
        dev = int(parts[2])
        ino = int(parts[3])
    except (ValueError, UnicodeDecodeError):
        sys.exit(4)
    if remaining_ms < 0:
        sys.exit(4)
    return remaining_ms, dev, ino


def wait_retry():
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        sys.exit(2)
    try:
        ready, _, _ = select.select([0], [], [], min(0.025, remaining))
    except (OSError, ValueError):
        sys.exit(2)
    if not ready:
        if time.monotonic() >= deadline:
            sys.exit(2)
        return
    try:
        chunk = os.read(0, 4096)
    except OSError:
        sys.exit(2)
    if len(chunk) == 0:
        sys.exit(2)


def parent_gone_now():
    try:
        ready, _, _ = select.select([0], [], [], 0)
    except (OSError, ValueError):
        return True
    if not ready:
        return False
    try:
        chunk = os.read(0, 4096)
    except OSError:
        return True
    return len(chunk) == 0


def validate_fd(fd):
    try:
        info = os.fstat(fd)
    except OSError:
        sys.exit(5)
    if info.st_dev != expected_dev or info.st_ino != expected_ino:
        sys.exit(5)
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != expected_uid
        or (info.st_mode & 0o077) != 0
        or info.st_nlink != 1
        or info.st_size > 1024
    ):
        unsafe()
    return info


def same_path():
    try:
        current = os.lstat(path)
    except OSError:
        return False
    return (
        stat.S_ISREG(current.st_mode)
        and current.st_dev == expected_dev
        and current.st_ino == expected_ino
    )


def read_content(fd):
    os.lseek(fd, 0, os.SEEK_SET)
    chunks = []
    total = 0
    while total <= 1024:
        try:
            chunk = os.read(fd, 1025 - total)
        except OSError:
            sys.exit(5)
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
    if total > 1024:
        unsafe()
    return b"".join(chunks)


def owner_state(fd):
    raw = read_content(fd)
    if len(raw) == 0:
        return "empty"
    try:
        value = json.loads(raw.decode("utf-8"))
    except Exception:
        unsafe()
    if not isinstance(value, dict):
        unsafe()
    pid = value.get("pid")
    if type(pid) is not int or pid <= 0 or pid > 0x7FFFFFFF:
        unsafe()
    if "token" in value:
        saved_token = value.get("token")
        if not isinstance(saved_token, str) or re.fullmatch(r"[0-9a-f]{32}", saved_token) is None:
            unsafe()
    if pid == parent_pid:
        return "stale"
    try:
        os.kill(pid, 0)
        return "live"
    except ProcessLookupError:
        return "stale"
    except PermissionError:
        return "live"
    except OSError as error:
        return "stale" if error.errno == errno.ESRCH else "live"


remaining_ms, expected_dev, expected_ino = wait_for_go()
deadline = time.monotonic() + remaining_ms / 1000.0
flags = os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
try:
    fd = os.open(path, flags)
except OSError as error:
    if error.errno in (errno.ELOOP, errno.EISDIR, errno.ENXIO, errno.ENOTDIR, errno.ENOENT):
        sys.exit(5)
    sys.exit(4)
try:
    while True:
        validate_fd(fd)
        if not same_path():
            sys.exit(5)
        state = owner_state(fd)
        if state != "live":
            break
        wait_retry()
        if parent_gone_now():
            sys.exit(2)
    if parent_gone_now():
        sys.exit(2)
    validate_fd(fd)
    if not same_path():
        sys.exit(5)
    os.ftruncate(fd, 0)
    os.lseek(fd, 0, os.SEEK_SET)
    os.write(fd, ('{"pid":' + str(parent_pid) + ',"token":"' + token + '"}\\n').encode("ascii"))
    os.write(1, b"LOCKED\\n")
    try:
        while os.read(0, 4096):
            pass
    except OSError:
        pass
finally:
    try:
        os.close(fd)
    except OSError:
        pass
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

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function stopHelper(child, immediate) {
  if (!child) return;
  child.stdin?.on("error", () => {});
  if (child.exitCode !== null || child.signalCode !== null) {
    child.stdin?.end();
    return;
  }
  const exited = new Promise((resolve) => child.once("exit", resolve));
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

async function openLockedPath(path) {
  let handle;
  try {
    handle = await open(path, LOCK_OPEN_FLAGS, 0o600);
  } catch (error) {
    if (error?.code === "EAGAIN" || error?.code === "EWOULDBLOCK") throw error;
    if (
      error?.code === "ELOOP" ||
      error?.code === "EISDIR" ||
      error?.code === "ENXIO" ||
      error?.code === "ENOTDIR" ||
      error?.code === "ENOTSUP" ||
      error?.code === "EOPNOTSUPP"
    ) {
      throw unsafeLockError();
    }
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    const uid = process.getuid();
    if (
      !info.isFile() ||
      info.uid !== BigInt(uid) ||
      (info.mode & 0o077n) !== 0n ||
      info.nlink !== 1n ||
      info.size > BigInt(LOCK_FILE_LIMIT)
    ) {
      throw unsafeLockError();
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function spawnLockHelper(path, timeoutMs, token) {
  const child = execFile(
    "python3",
    [
      "-c",
      LOCK_HELPER,
      path,
      String(process.getuid()),
      String(process.pid),
      String(Math.max(0, Math.round(timeoutMs))),
      token,
    ],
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
  return child;
}

async function waitForOutcome(child, timeoutMs) {
  return await new Promise((resolve, reject) => {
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
    timer.unref?.();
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
      if (code === 2) finish("busy");
      else if (code === 3) finish("unsafe");
      else if (code === 5) finish("restart");
      else finish(undefined, new Error(`T3 connection lock helper failed${code === null ? "" : ` (${code})`}`));
    };
    child.once("exit", handleExit);
    if (child.exitCode !== null || child.signalCode !== null) handleExit(child.exitCode);
  });
}

async function acquireLock(path, timeoutMs) {
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + timeoutMs;
  let child;
  let handle;
  let timedOut = false;
  let timeoutTimer;
  const timeoutWait = new Promise((resolve) => {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, timeoutMs);
    timeoutTimer.unref?.();
  });
  const cleanup = async (immediate) => {
    clearTimeout(timeoutTimer);
    if (child) {
      const current = child;
      child = undefined;
      await stopHelper(current, immediate).catch(() => {});
    }
    if (handle) {
      const current = handle;
      handle = undefined;
      await current.close().catch(() => {});
    }
  };
  try {
    child = await spawnLockHelper(path, timeoutMs, token);
    for (;;) {
      try {
        handle = await openLockedPath(path);
        break;
      } catch (error) {
        if (error?.code !== "EAGAIN" && error?.code !== "EWOULDBLOCK") throw error;
        if (timedOut) throw new Error("T3 connection is locked");
        await Promise.race([delay(LOCK_POLL_MS), timeoutWait]);
        if (timedOut) throw new Error("T3 connection is locked");
      }
    }
    clearTimeout(timeoutTimer);
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("T3 connection is locked");
    const info = await handle.stat({ bigint: true });
    const remaining = Math.max(0, deadline - Date.now());
    child.stdin.write(`GO ${Math.max(0, Math.round(remaining))} ${info.dev} ${info.ino}\n`);
    const outcome = await waitForOutcome(child, remaining + LOCK_HELPER_GRACE_MS);
    if (outcome === "locked") {
      const acquired = { child, handle };
      child = undefined;
      handle = undefined;
      return acquired;
    }
    await cleanup(true);
    if (outcome === "restart") return { restarted: true };
    if (outcome === "busy") throw new Error("T3 connection is locked");
    throw unsafeLockError();
  } catch (error) {
    await cleanup(true);
    throw error;
  }
}

export async function withT3ConfigLock(update, options = {}) {
  if (process.platform !== "darwin") throw new Error("T3 connection requires macOS");
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new RangeError("Invalid T3 connection lock timeout");
  const root = t3StateRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, LOCK_FILE_NAME);
  const deadline = Date.now() + timeoutMs;
  let acquired;
  for (;;) {
    const remaining = Math.max(0, deadline - Date.now());
    const result = await acquireLock(path, remaining);
    if (result.restarted) {
      if (Date.now() >= deadline) throw new Error("T3 connection is locked");
      continue;
    }
    acquired = result;
    break;
  }
  const { child, handle } = acquired;
  try {
    return await update();
  } finally {
    await stopHelper(child, false).catch(() => {});
    await handle.truncate(0).catch(() => {});
    await handle.close().catch(() => {});
  }
}
