import { randomBytes } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const LOCK_TIMEOUT_MS = 30000;
const LOCK_RETRY_MS = 100;
const LOCK_FILE_NAME = "t3code-connect.lock";
const LOCK_FILE_LIMIT = 1024;
const TOKEN_PATTERN = /^[0-9a-f]{32}$/u;

// Mirrors agentDeckStateRoot("darwin") in src/runtime/paths.ts (plain Node script cannot import TS).
export function t3StateRoot() {
  const parent = join(homedir(), "Library", "Application Support");
  const target = join(parent, "AgentDeck");
  const legacy = join(parent, "CodexDeck");
  return !existsSync(target) && existsSync(legacy) ? legacy : target;
}

function isPrivateLockFile(info) {
  return info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0 && info.size <= LOCK_FILE_LIMIT;
}

function isSameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function newOwner() {
  return { pid: process.pid, token: randomBytes(16).toString("hex") };
}

function parseOwner(raw) {
  if (raw.length === 0) return { kind: "empty" };
  if (Buffer.byteLength(raw) > LOCK_FILE_LIMIT) return { kind: "unsafe" };
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: "unsafe" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "unsafe" };
  if (!Number.isSafeInteger(value.pid) || value.pid <= 0 || value.pid > 0x7fffffff) return { kind: "unsafe" };
  if (typeof value.token !== "string" || !TOKEN_PATTERN.test(value.token)) return { kind: "unsafe" };
  return { kind: "owned", pid: value.pid, token: value.token };
}

async function readLockFile(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return { kind: "missing" };
    return { kind: "unsafe" };
  }
  try {
    const info = await file.stat();
    if (!isPrivateLockFile(info)) return { kind: "unsafe" };
    const raw = await readBounded(file, LOCK_FILE_LIMIT);
    if (raw === undefined) return { kind: "unsafe" };
    return { ...parseOwner(raw.toString("utf8")), info };
  } catch {
    return { kind: "unsafe" };
  } finally {
    await file.close().catch(() => {});
  }
}

async function readBounded(file, limit) {
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  while (length <= limit) {
    const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return length > limit ? undefined : buffer.subarray(0, length);
}

function ownerIsDead(pid) {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

async function removeIfUnchanged(path, info, token) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return;
  }
  try {
    const current = await file.stat();
    if (!isSameFile(current, info) || !isPrivateLockFile(current)) return;
    if (token !== undefined) {
      const raw = await readBounded(file, LOCK_FILE_LIMIT);
      if (raw === undefined) return;
      const owner = parseOwner(raw.toString("utf8"));
      if (owner.kind !== "owned" || owner.token !== token) return;
    }
  } catch {
    return;
  } finally {
    await file.close().catch(() => {});
  }
  try {
    const current = await lstat(path);
    if (!current.isFile() || !isSameFile(current, info)) return;
    await rm(path, { force: true });
  } catch {}
}

async function openReclaimGuard(guardPath) {
  try {
    return await open(
      guardPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch {
    return undefined;
  }
}

async function reclaimDeadLock(path) {
  const guardPath = `${path}.reclaim`;
  const guard = await openReclaimGuard(guardPath);
  if (!guard) return false;
  const guardOwner = newOwner();
  let guardInfo;
  let guardWritten = false;
  try {
    guardInfo = await guard.stat();
    await guard.writeFile(JSON.stringify(guardOwner));
    guardWritten = true;
    const state = await readLockFile(path);
    if (state.kind !== "owned" || !ownerIsDead(state.pid)) return false;
    let file;
    try {
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return false;
    }
    try {
      const info = await file.stat();
      if (!isSameFile(info, state.info) || !isPrivateLockFile(info)) return false;
      const raw = await readBounded(file, LOCK_FILE_LIMIT);
      if (raw === undefined) return false;
      const owner = parseOwner(raw.toString("utf8"));
      if (owner.kind !== "owned" || owner.token !== state.token || owner.pid !== state.pid) return false;
      if (!ownerIsDead(owner.pid)) return false;
      const current = await lstat(path);
      if (!current.isFile() || !isSameFile(current, info)) return false;
      await rm(path, { force: true });
      return true;
    } catch {
      return false;
    } finally {
      await file.close().catch(() => {});
    }
  } catch {
    return false;
  } finally {
    await guard.close().catch(() => {});
    if (guardInfo) await removeIfUnchanged(guardPath, guardInfo, guardWritten ? guardOwner.token : undefined);
  }
}

export async function withT3ConfigLock(update) {
  if (process.platform !== "darwin") throw new Error("T3 connection requires macOS");
  const root = t3StateRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, LOCK_FILE_NAME);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let lock;
  let owner;
  let info;
  while (!lock) {
    try {
      lock = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      if (error.code !== "EEXIST" || Date.now() >= deadline) throw new Error("T3 connection is locked");
      const state = await readLockFile(path);
      if (state.kind === "owned" && ownerIsDead(state.pid) && (await reclaimDeadLock(path))) continue;
      if (Date.now() >= deadline) throw new Error("T3 connection is locked");
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      continue;
    }
    owner = newOwner();
    try {
      info = await lock.stat();
      await lock.writeFile(JSON.stringify(owner));
    } catch (error) {
      await lock.close().catch(() => {});
      if (info) await removeIfUnchanged(path, info);
      throw error;
    }
  }
  try {
    return await update();
  } finally {
    await lock.close().catch(() => {});
    await removeIfUnchanged(path, info, owner.token);
    // The launcher may have renamed CodexDeck to AgentDeck meanwhile, taking this lock file along.
    const currentRoot = t3StateRoot();
    if (currentRoot !== root) await removeIfUnchanged(join(currentRoot, LOCK_FILE_NAME), info, owner.token);
  }
}
