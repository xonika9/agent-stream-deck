import { open } from "node:fs/promises";
import { crc32, inflateRawSync } from "node:zlib";

export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
export const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 20_000;

export async function readBoundedArchive(path, maxBytes = MAX_ARCHIVE_BYTES) {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    if (size > maxBytes) throw new Error(`archive exceeds ${maxBytes} bytes`);
    let archive = Buffer.allocUnsafe(size);
    let total = 0;
    while (true) {
      if (total === archive.length) {
        const probe = Buffer.allocUnsafe(1);
        const { bytesRead } = await handle.read(probe, 0, 1, null);
        if (bytesRead === 0) return archive.subarray(0, total);
        if (total === maxBytes) throw new Error(`archive exceeds ${maxBytes} bytes`);
        const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(total + 1024 * 1024, total * 2)));
        archive.copy(grown, 0, 0, total);
        grown[total++] = probe[0];
        archive = grown;
      }
      const { bytesRead } = await handle.read(archive, total, archive.length - total, null);
      if (bytesRead === 0) return archive.subarray(0, total);
      total += bytesRead;
    }
  } finally {
    await handle.close();
  }
}

export function findEndOfCentralDirectory(archive) {
  const minimumOffset = Math.max(0, archive.length - 65_557);
  for (let offset = archive.length - 22; offset >= minimumOffset; offset -= 1) {
    if (archive.readUInt32LE(offset) !== 0x06054b50) continue;
    const disk = archive.readUInt16LE(offset + 4);
    const centralDisk = archive.readUInt16LE(offset + 6);
    const diskEntries = archive.readUInt16LE(offset + 8);
    const totalEntries = archive.readUInt16LE(offset + 10);
    const centralSize = archive.readUInt32LE(offset + 12);
    const centralOffset = archive.readUInt32LE(offset + 16);
    const commentLength = archive.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength !== archive.length) continue;
    if (disk !== 0 || centralDisk !== 0 || diskEntries !== totalEntries) continue;
    if (centralOffset !== 0xffffffff && centralSize !== 0xffffffff && centralOffset + centralSize !== offset) continue;
    return offset;
  }
  throw new Error("ZIP end-of-central-directory record not found");
}

function zip64Values(extra, fields) {
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const id = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    const end = offset + 4 + size;
    if (end > extra.length) throw new Error("invalid ZIP extra field bounds");
    if (id === 0x0001) {
      let valueOffset = offset + 4;
      const values = {};
      for (const field of fields) {
        if (valueOffset + 8 > end) throw new Error("incomplete ZIP64 extra field");
        const value = extra.readBigUInt64LE(valueOffset);
        if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("ZIP64 value exceeds the safe integer range");
        values[field] = Number(value);
        valueOffset += 8;
      }
      return values;
    }
    offset = end;
  }
  throw new Error("missing ZIP64 extra field");
}

export function readCentralDirectory(
  archive,
  { maxArchiveBytes = MAX_ARCHIVE_BYTES, maxEntries = MAX_ZIP_ENTRIES } = {},
) {
  if (archive.length > maxArchiveBytes) throw new Error(`archive exceeds ${maxArchiveBytes} bytes`);
  const endOffset = findEndOfCentralDirectory(archive);
  const entryCount = archive.readUInt16LE(endOffset + 10);
  const centralSize = archive.readUInt32LE(endOffset + 12);
  const centralOffset = archive.readUInt32LE(endOffset + 16);
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff)
    throw new Error("ZIP64 archives are not supported");
  const centralEnd = centralOffset + centralSize;
  if (entryCount > maxEntries || centralEnd !== endOffset) throw new Error("invalid ZIP central directory bounds");

  const entries = [];
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > centralEnd || archive.readUInt32LE(offset) !== 0x02014b50)
      throw new Error("invalid ZIP central directory entry");
    const flags = archive.readUInt16LE(offset + 8);
    const method = archive.readUInt16LE(offset + 10);
    const expectedCrc = archive.readUInt32LE(offset + 16);
    let compressedSize = archive.readUInt32LE(offset + 20);
    let uncompressedSize = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    let localOffset = archive.readUInt32LE(offset + 42);
    const nextOffset = offset + 46 + nameLength + extraLength + commentLength;
    if (nextOffset > centralEnd) throw new Error("invalid ZIP entry bounds");
    const nameBytes = archive.subarray(offset + 46, offset + 46 + nameLength);
    const name = nameBytes.toString(flags & 0x800 ? "utf8" : "latin1");
    const zip64Fields = [];
    if (uncompressedSize === 0xffffffff) zip64Fields.push("uncompressedSize");
    if (compressedSize === 0xffffffff) zip64Fields.push("compressedSize");
    if (localOffset === 0xffffffff) zip64Fields.push("localOffset");
    if (zip64Fields.length) {
      const extra = archive.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength);
      const values = zip64Values(extra, zip64Fields);
      if (values.uncompressedSize !== undefined) uncompressedSize = values.uncompressedSize;
      if (values.compressedSize !== undefined) compressedSize = values.compressedSize;
      if (values.localOffset !== undefined) localOffset = values.localOffset;
    }
    const mode = archive.readUInt32LE(offset + 38) >>> 16;
    entries.push({
      name,
      nameBytes,
      flags,
      method,
      expectedCrc,
      compressedSize,
      uncompressedSize,
      localOffset,
      mode,
    });
    offset = nextOffset;
  }
  if (offset !== centralEnd) throw new Error("ZIP central directory size mismatch");
  return entries;
}

export function extractZipEntry(
  archive,
  entry,
  safeName = entry.name,
  {
    maxArchiveBytes = MAX_ARCHIVE_BYTES,
    maxEntryBytes = MAX_ENTRY_BYTES,
    remainingBudget = MAX_TOTAL_UNCOMPRESSED_BYTES,
  } = {},
) {
  const { nameBytes, flags, method, expectedCrc, compressedSize, uncompressedSize, localOffset } = entry;
  if ((flags & 1) !== 0) throw new Error(`${safeName}: encrypted ZIP entries are not supported`);
  if (compressedSize > maxArchiveBytes || uncompressedSize > maxEntryBytes)
    throw new Error(`${safeName}: ZIP entry is too large to audit safely`);
  if (localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== 0x04034b50)
    throw new Error(`${safeName}: invalid ZIP local header`);
  const localFlags = archive.readUInt16LE(localOffset + 6);
  const localMethod = archive.readUInt16LE(localOffset + 8);
  const localNameLength = archive.readUInt16LE(localOffset + 26);
  const localExtraLength = archive.readUInt16LE(localOffset + 28);
  const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
  if (dataOffset + compressedSize > archive.length) throw new Error(`${safeName}: invalid ZIP data bounds`);
  const localName = archive.subarray(localOffset + 30, localOffset + 30 + localNameLength);
  if (localFlags !== flags || localMethod !== method || !localName.equals(nameBytes))
    throw new Error(`${safeName}: ZIP local and central headers disagree`);
  const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);
  const contents =
    method === 0
      ? compressed
      : method === 8
        ? inflateRawSync(compressed, { maxOutputLength: Math.min(maxEntryBytes, remainingBudget) })
        : null;
  if (!contents) throw new Error(`${safeName}: unsupported ZIP compression method ${method}`);
  if (contents.length !== uncompressedSize) throw new Error(`${safeName}: ZIP entry size mismatch`);
  if (crc32(contents) !== expectedCrc) throw new Error(`${safeName}: ZIP entry CRC-32 mismatch`);
  return contents;
}
