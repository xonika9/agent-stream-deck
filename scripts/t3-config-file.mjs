import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";

const MAX_CONFIG_BYTES = 16384;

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

export async function readT3Config(path) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (
        !info.isFile() ||
        info.uid !== process.getuid?.() ||
        (info.mode & 0o077) !== 0 ||
        info.size > MAX_CONFIG_BYTES
      )
        throw new Error("Unprotected configuration");
      const contents = await readBounded(file, MAX_CONFIG_BYTES);
      if (contents === undefined) throw new Error("Unprotected configuration");
      const parsed = JSON.parse(contents.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid configuration");
      return parsed;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

export async function writeT3Config(path, config) {
  const contents = `${JSON.stringify(config)}\n`;
  if (Buffer.byteLength(contents) > MAX_CONFIG_BYTES) throw new Error("Configuration too large");
  const temporary = `${path}.${process.pid}.tmp`;
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(contents);
    await file.close();
    await rename(temporary, path);
  } catch (error) {
    await file.close();
    await rm(temporary, { force: true });
    throw error;
  }
}
