import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import type { CodexHost } from "#agents";
import { readBoundedRegularFile } from "./file-read.js";
import { agentDeckStateRoot } from "./paths.js";

const MAX_HOST_FILE_BYTES = 64 * 1024;

export async function getOrCreateHostIdentity(path = hostFile()): Promise<CodexHost> {
  const existing = await readHostIdentity(path);
  const codexVersion =
    (await readCodexVersion(join(dirname(path), "codex-micro-bridge.json"))) ?? existing?.codexVersion;
  const platform = process.platform === "darwin" ? "darwin" : "win32";
  const value: CodexHost = {
    hostId: existing?.hostId ?? randomUUID(),
    hostName: existing?.hostName || hostname(),
    platform,
    ...(codexVersion ? { codexVersion } : {}),
  };
  if (
    !existing ||
    existing.hostName !== value.hostName ||
    existing.platform !== value.platform ||
    existing.codexVersion !== value.codexVersion
  ) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    let created = false;
    try {
      await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      created = true;
      await rename(temporary, path);
    } catch (error) {
      if (created || (error as NodeJS.ErrnoException).code !== "EEXIST") {
        await rm(temporary, { force: true }).catch(() => {});
      }
      throw error;
    }
  }
  return value;
}

export async function readHostIdentity(path = hostFile()): Promise<CodexHost | null> {
  try {
    const raw = await readBoundedRegularFile(path, MAX_HOST_FILE_BYTES);
    if (raw === null) return null;
    const value = JSON.parse(raw) as Partial<CodexHost>;
    if (!isUuid(value.hostId) || typeof value.hostName !== "string" || !value.hostName.trim()) return null;
    const platform = value.platform === "darwin" ? "darwin" : "win32";
    const codexVersion = normalizeCodexVersion(value.codexVersion);
    return {
      hostId: value.hostId,
      hostName: value.hostName.trim(),
      platform,
      ...(codexVersion ? { codexVersion } : {}),
    };
  } catch {
    return null;
  }
}

async function readCodexVersion(path: string): Promise<string | undefined> {
  try {
    const raw = await readBoundedRegularFile(path, MAX_HOST_FILE_BYTES);
    if (raw === null) return undefined;
    const value = JSON.parse(raw) as { codexVersion?: unknown };
    return normalizeCodexVersion(value.codexVersion);
  } catch {
    return undefined;
  }
}

function normalizeCodexVersion(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 64) : undefined;
}

function hostFile(): string {
  return join(agentDeckStateRoot(), "host.json");
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}
