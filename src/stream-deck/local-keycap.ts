import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { agentDeckStateRoot } from "../runtime/paths.js";

const LOCAL_ICON_MAX_BYTES = 256 * 1024;
const LOCAL_ICON_ID = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const READ_CHUNK_BYTES = 64 * 1024;

export async function readLocalKeycapSvg(keycapId: string): Promise<string | null> {
  if (!LOCAL_ICON_ID.test(keycapId)) return null;
  const iconRoot = join(agentDeckStateRoot(), "icons");
  const root = await realpath(iconRoot);
  const path = join(iconRoot, `${keycapId}.svg`);
  const entry = await lstat(path);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size > LOCAL_ICON_MAX_BYTES) return null;
  const resolved = await realpath(path);
  const inside = relative(root, resolved);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
  const noFollow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
  const nonBlocking = "O_NONBLOCK" in constants ? constants.O_NONBLOCK : 0;
  const handle = await open(path, constants.O_RDONLY | noFollow | nonBlocking);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > LOCAL_ICON_MAX_BYTES || before.dev !== entry.dev || before.ino !== entry.ino)
      return null;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < LOCAL_ICON_MAX_BYTES) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, LOCAL_ICON_MAX_BYTES - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const after = await handle.stat();
    if (!after.isFile() || after.size > LOCAL_ICON_MAX_BYTES || after.dev !== entry.dev || after.ino !== entry.ino)
      return null;
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}
