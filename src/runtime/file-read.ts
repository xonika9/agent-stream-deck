import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";

export type BoundedRegularFileOptions = {
  accept?: (stat: Stats) => boolean;
};

/**
 * Reads a bounded UTF-8 regular file without following symlinks or blocking on FIFOs.
 * Returns `null` when the target fails regular-file, ownership, size, identity, or caller checks.
 */
export async function readBoundedRegularFile(
  path: string,
  maxBytes: number,
  options?: BoundedRegularFileOptions,
): Promise<string | null> {
  const entry = await lstat(path);
  if (entry.isSymbolicLink() || !entry.isFile() || entry.size > maxBytes) return null;
  const noFollow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
  const nonBlocking = "O_NONBLOCK" in constants ? constants.O_NONBLOCK : 0;
  const handle = await open(path, constants.O_RDONLY | noFollow | nonBlocking);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes || info.dev !== entry.dev || info.ino !== entry.ino) return null;
    const expectedUid = process.platform === "win32" ? undefined : process.getuid?.();
    if (expectedUid !== undefined && info.uid !== expectedUid) return null;
    if (options?.accept && !options.accept(info)) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length <= maxBytes) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxBytes) return null;
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}
