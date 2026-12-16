import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { agentDeckStateRoot } from "./paths.js";
import type { CodexHost } from "#agents";

export async function getOrCreateHostIdentity(path = hostFile()): Promise<CodexHost> {
  const existing = await readHostIdentity(path);
  const codexVersion = await readCodexVersion(join(dirname(path), "codex-micro-bridge.json"));
  const platform = process.platform === "darwin" ? "darwin" : "win32";
  const value: CodexHost = {
    hostId: existing?.hostId ?? randomUUID(),
    hostName: existing?.hostName || hostname(),
    platform,
    ...(codexVersion ? { codexVersion } : existing?.codexVersion ? { codexVersion: existing.codexVersion } : {}),
  };
  if (
    !existing ||
    existing.hostName !== value.hostName ||
    existing.platform !== value.platform ||
    existing.codexVersion !== value.codexVersion
  ) {
    await mkdir(dirname(path), { recursive: true });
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
    const value = JSON.parse(await readFile(path, "utf8")) as Partial<CodexHost>;
    if (!isUuid(value.hostId) || typeof value.hostName !== "string" || !value.hostName.trim()) return null;
    const platform = value.platform === "darwin" ? "darwin" : "win32";
    const codexVersion =
      typeof value.codexVersion === "string" && value.codexVersion.trim()
        ? value.codexVersion.trim().slice(0, 64)
        : undefined;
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
    const value = JSON.parse(await readFile(path, "utf8")) as { codexVersion?: unknown };
    return typeof value.codexVersion === "string" && value.codexVersion.trim()
      ? value.codexVersion.trim().slice(0, 64)
      : undefined;
  } catch {
    return undefined;
  }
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
