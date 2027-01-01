import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { MAX_CONFIG_BYTES, parseConfigObject, readPrivateConfigRaw } from "./t3-validation.mjs";

export async function readT3Config(path) {
  try {
    return parseConfigObject(await readPrivateConfigRaw(path), "Invalid configuration");
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

export async function writeT3Config(path, config) {
  const contents = `${JSON.stringify(config)}\n`;
  if (Buffer.byteLength(contents) > MAX_CONFIG_BYTES) throw new Error("Configuration too large");
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let openHandle = true;
  try {
    await file.writeFile(contents);
    await file.sync();
    openHandle = false;
    await file.close();
    await rename(temporary, path);
  } catch (error) {
    if (openHandle) await file.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
