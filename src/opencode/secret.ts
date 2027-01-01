import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { agentDeckStateRoot } from "../runtime/paths.js";
import { isRecord } from "./validation.js";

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
  const noFollow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
  const nonBlocking = "O_NONBLOCK" in constants ? constants.O_NONBLOCK : 0;
  const path = join(root, "opencode-identity.key");
  let exists = true;
  try {
    await lstat(path);
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") throw error;
    exists = false;
  }
  if (!exists) {
    const created = randomBytes(SECRET_BYTES);
    const staged = join(root, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}-opencode-identity.key`);
    let ownsStaged = false;
    try {
      const stagedHandle = await open(
        staged,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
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
        if (!isRecord(error) || error.code !== "EEXIST") throw error;
      }
    } finally {
      if (ownsStaged) await unlink(staged).catch(() => undefined);
    }
  }

  const handle = await open(path, constants.O_RDONLY | noFollow | nonBlocking);
  try {
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.size !== SECRET_BYTES ||
      (metadata.mode & 0o077) !== 0 ||
      (uid != null && metadata.uid !== uid)
    )
      throw new Error("OpenCode identity secret is unsafe.");
    const buffer = Buffer.alloc(SECRET_BYTES + 1);
    let length = 0;
    while (length <= SECRET_BYTES) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== SECRET_BYTES) throw new Error("OpenCode identity secret is invalid.");
    return Buffer.from(buffer.subarray(0, length));
  } finally {
    await handle.close().catch(() => undefined);
  }
}
