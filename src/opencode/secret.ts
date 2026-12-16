import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { agentDeckStateRoot } from "../runtime/paths.js";

const SECRET_BYTES = 32;

export async function getOrCreateOpenCodeIdentitySecret(root = agentDeckStateRoot()): Promise<Buffer> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const rootMetadata = await lstat(root);
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (
    !rootMetadata.isDirectory() ||
    rootMetadata.isSymbolicLink() ||
    (rootMetadata.mode & 0o022) !== 0 ||
    (uid != null && rootMetadata.uid !== uid)
  )
    throw new Error("Agent Deck state directory is unsafe.");
  const path = join(root, "opencode-identity.key");
  let exists = true;
  try {
    await lstat(path);
  } catch (error) {
    if (!record(error) || error.code !== "ENOENT") throw error;
    exists = false;
  }
  if (!exists) {
    const created = randomBytes(SECRET_BYTES);
    // Stage beside the key so publication is an atomic link that cannot replace an existing file.
    const staged = join(root, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}-opencode-identity.key`);
    let ownsStaged = false;
    try {
      const stagedHandle = await open(
        staged,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      ownsStaged = true;
      try {
        await stagedHandle.writeFile(created);
        await stagedHandle.sync();
      } finally {
        await stagedHandle.close();
      }
      try {
        await link(staged, path);
      } catch (error) {
        if (!record(error) || error.code !== "EEXIST") throw error;
      }
    } finally {
      if (ownsStaged) await unlink(staged).catch(() => undefined);
    }
  }

  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.size !== SECRET_BYTES ||
      (metadata.mode & 0o077) !== 0 ||
      (uid != null && metadata.uid !== uid)
    )
      throw new Error("OpenCode identity secret is unsafe.");
    const value = await handle.readFile();
    if (value.length !== SECRET_BYTES) throw new Error("OpenCode identity secret is invalid.");
    return value;
  } finally {
    await handle.close();
  }
}

function record(value: unknown): value is { code?: unknown } {
  return typeof value === "object" && value !== null;
}
