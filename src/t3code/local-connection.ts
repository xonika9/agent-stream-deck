import type { Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readBoundedRegularFile } from "../runtime/file-read.js";
import { agentDeckStateRoot } from "../runtime/paths.js";

export const TOKEN_PATTERN = /^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/u;
export const ENVIRONMENT_ID_PATTERN = /^[A-Za-z0-9-]{1,128}$/u;

const MAX_CONFIG_BYTES = 16_384;
const MAX_RUNTIME_BYTES = 16_384;
const MAX_ENVIRONMENT_ID_BYTES = 1024;
const MAX_PID = 2_147_483_647;

export type RecordValue = Record<string, unknown>;
export type LocalConnection = { origin: string; token: string; pid: number };
export type LocalConnectionOptions = { configPath?: string; runtimePath?: string };

export function defaultT3ConfigPath(): string {
  return join(agentDeckStateRoot("darwin"), "t3code.json");
}

export function defaultT3RuntimePath(): string {
  return join(homedir(), ".t3", "userdata", "server-runtime.json");
}

export async function readLocalConnection(options: LocalConnectionOptions = {}): Promise<LocalConnection> {
  const config = await readPrivateConfig(options.configPath ?? defaultT3ConfigPath());
  return validateLocalRuntime(config, options.runtimePath ?? defaultT3RuntimePath());
}

export async function validateLocalRuntime(config: RecordValue, runtimePath: string): Promise<LocalConnection> {
  const origin = loopbackOrigin(config.origin);
  const token = config.token;
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) throw new Error("Invalid token");
  const runtime = asRecord(await readRuntimeFile(runtimePath));
  if (runtime.version !== 1 || runtime.origin !== origin) throw new Error("Invalid runtime");
  const pid = runtimePid(runtime.pid);
  if (pid === undefined) throw new Error("Invalid runtime");
  process.kill(pid, 0);
  return { origin, token, pid };
}

export async function readPrivateConfig(path: string): Promise<RecordValue> {
  const raw = await readBoundedLocalFile(
    path,
    MAX_CONFIG_BYTES,
    (stat) => stat.nlink === 1 && (stat.mode & 0o077) === 0,
    "Unprotected configuration",
  );
  return asRecord(JSON.parse(raw));
}

export async function readLocalEnvironmentId(runtimePath: string): Promise<string | undefined> {
  const value = await readBoundedLocalFile(
    join(dirname(runtimePath), "environment-id"),
    MAX_ENVIRONMENT_ID_BYTES,
    undefined,
    "Invalid environment id",
  ).catch(() => "");
  return ENVIRONMENT_ID_PATTERN.exec(value.trim())?.[0];
}

export function asRecord(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid object");
  return value as RecordValue;
}

function runtimePid(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_PID ? value : undefined;
}

function loopbackOrigin(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid origin");
  const url = new URL(value);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.origin !== value)
    throw new Error("Only loopback origins are supported");
  return url.origin;
}

async function readRuntimeFile(path: string): Promise<unknown> {
  const raw = await readBoundedLocalFile(path, MAX_RUNTIME_BYTES, undefined, "Invalid runtime");
  return JSON.parse(raw);
}

async function readBoundedLocalFile(
  path: string,
  limit: number,
  accept: ((stat: Stats) => boolean) | undefined,
  message: string,
): Promise<string> {
  const raw = await readBoundedRegularFile(path, limit, accept ? { accept } : undefined);
  if (raw === null) throw new Error(message);
  return raw;
}
