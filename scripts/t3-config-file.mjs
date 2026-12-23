import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";

const MAX_CONFIG_BYTES = 16384;

export async function readT3Config(path) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (
        !info.isFile() ||
        info.uid !== process.getuid?.() ||
        (info.mode & 0o077) !== 0 ||
        info.size > MAX_CONFIG_BYTES
      )
        throw new Error("Unprotected configuration");
      const parsed = JSON.parse(await file.readFile("utf8"));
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
