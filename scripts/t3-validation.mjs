import { constants } from "node:fs";
import { open } from "node:fs/promises";

export const TOKEN_PATTERN = /^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/u;
export const MAX_CONFIG_BYTES = 16_384;
export const MAX_RUNTIME_BYTES = 16_384;
export const MAX_PID = 2_147_483_647;
export const MAX_SAVED_CONNECTIONS = 8;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]"]);
const UNPROTECTED = "Unprotected configuration";
const INVALID_RUNTIME = "Invalid runtime";

export function isT3Token(value) {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

export function parseConfigObject(raw, message = "Invalid configuration") {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(message);
  return parsed;
}

export function validateLoopbackOrigin(value) {
  if (typeof value !== "string") throw new Error("Invalid origin");
  const url = new URL(value);
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || url.origin !== value) {
    throw new Error("Only loopback origins are supported");
  }
  return url.origin;
}

export function validateRuntimePid(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_PID ? value : undefined;
}

export function parseT3Runtime(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(INVALID_RUNTIME);
  const origin = validateLoopbackOrigin(value.origin);
  const pid = validateRuntimePid(value.pid);
  if (value.version !== 1 || pid === undefined) throw new Error(INVALID_RUNTIME);
  return { version: 1, origin, pid };
}

export async function readBoundedRegularFile(path, options) {
  const { limit, message, requirePrivateMode = false } = options;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.size > limit ||
      info.uid !== process.getuid?.() ||
      (requirePrivateMode && ((info.mode & 0o077) !== 0 || info.nlink !== 1))
    ) {
      throw new Error(message);
    }
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length <= limit) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error(message);
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    await file.close();
  }
}

export async function readPrivateConfigRaw(path) {
  return readBoundedRegularFile(path, {
    limit: MAX_CONFIG_BYTES,
    message: UNPROTECTED,
    requirePrivateMode: true,
  });
}

export async function readLocalRuntime(path) {
  const raw = await readBoundedRegularFile(path, { limit: MAX_RUNTIME_BYTES, message: INVALID_RUNTIME });
  return parseT3Runtime(JSON.parse(raw));
}
