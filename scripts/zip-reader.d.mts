export const MAX_ARCHIVE_BYTES: number;
export const MAX_ENTRY_BYTES: number;
export const MAX_TOTAL_UNCOMPRESSED_BYTES: number;
export const MAX_ZIP_ENTRIES: number;

export interface ZipCentralDirectoryEntry {
  name: string;
  nameBytes: Buffer;
  flags: number;
  method: number;
  expectedCrc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  mode: number;
}

export interface ReadCentralDirectoryOptions {
  maxArchiveBytes?: number;
  maxEntries?: number;
}

export interface ExtractZipEntryOptions {
  maxArchiveBytes?: number;
  maxEntryBytes?: number;
  remainingBudget?: number;
}

export function readBoundedArchive(path: string, maxBytes?: number): Promise<Buffer>;
export function findEndOfCentralDirectory(archive: Buffer): number;
export function readCentralDirectory(
  archive: Buffer,
  options?: ReadCentralDirectoryOptions,
): ZipCentralDirectoryEntry[];
export function extractZipEntry(
  archive: Buffer,
  entry: ZipCentralDirectoryEntry,
  safeName?: string,
  options?: ExtractZipEntryOptions,
): Buffer;
