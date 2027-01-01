import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import {
  extractZipEntry,
  findEndOfCentralDirectory,
  readBoundedArchive,
  readCentralDirectory,
} from "../scripts/zip-reader.mjs";

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EXTRA_ID = 0x0001;

interface EntrySpec {
  name: string | Buffer;
  data: Buffer;
  method?: number;
  flags?: number;
  mode?: number;
  localFlags?: number;
  localMethod?: number;
  localName?: Buffer;
  localExtra?: Buffer;
  localExtraLengthOverride?: number;
  localSignature?: number;
  centralExtra?: Buffer;
  centralComment?: Buffer;
  centralSignature?: number;
  crcOverride?: number;
  compressedOverride?: Buffer;
  compressedSizeOverride?: number;
  uncompressedSizeOverride?: number;
  localOffsetOverride?: number;
}

interface EocdOverrides {
  disk?: number;
  centralDisk?: number;
  diskEntries?: number;
  totalEntries?: number;
  centralSizeOverride?: number;
  centralOffsetOverride?: number;
  comment?: Buffer;
  commentLengthOverride?: number;
  signature?: number;
  extraCentralBytes?: Buffer;
}

function buildZip(entries: EntrySpec[], eocd: EocdOverrides = {}) {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const spec of entries) {
    const nameBytes = Buffer.isBuffer(spec.name) ? spec.name : Buffer.from(spec.name, "utf8");
    const method = spec.method ?? 0;
    const flags = spec.flags ?? 0;
    const mode = spec.mode ?? 0o100644;
    const compressed = spec.compressedOverride ?? (method === 8 ? deflateRawSync(spec.data) : spec.data);
    const localName = spec.localName ?? nameBytes;
    const localExtra = spec.localExtra ?? Buffer.alloc(0);
    const centralExtra = spec.centralExtra ?? Buffer.alloc(0);
    const centralComment = spec.centralComment ?? Buffer.alloc(0);
    const checksum = spec.crcOverride ?? crc32(spec.data);
    const compressedSize = spec.compressedSizeOverride ?? compressed.length;
    const uncompressedSize = spec.uncompressedSizeOverride ?? spec.data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(spec.localSignature ?? LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(spec.localFlags ?? flags, 6);
    local.writeUInt16LE(spec.localMethod ?? method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(localName.length, 26);
    local.writeUInt16LE(spec.localExtraLengthOverride ?? localExtra.length, 28);
    localParts.push(local, localName, localExtra, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(spec.centralSignature ?? CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(centralExtra.length, 30);
    central.writeUInt16LE(centralComment.length, 32);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(spec.localOffsetOverride ?? localOffset, 42);
    centralParts.push(central, nameBytes, centralExtra, centralComment);

    localOffset += local.length + localName.length + localExtra.length + compressed.length;
  }

  if (eocd.extraCentralBytes) centralParts.push(eocd.extraCentralBytes);
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const comment = eocd.comment ?? Buffer.alloc(0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(eocd.signature ?? EOCD_SIGNATURE, 0);
  end.writeUInt16LE(eocd.disk ?? 0, 4);
  end.writeUInt16LE(eocd.centralDisk ?? 0, 6);
  end.writeUInt16LE(eocd.diskEntries ?? entries.length, 8);
  end.writeUInt16LE(eocd.totalEntries ?? entries.length, 10);
  end.writeUInt32LE(eocd.centralSizeOverride ?? centralSize, 12);
  end.writeUInt32LE(eocd.centralOffsetOverride ?? localOffset, 16);
  end.writeUInt16LE(eocd.commentLengthOverride ?? comment.length, 20);

  return {
    archive: Buffer.concat([...localParts, ...centralParts, end, comment]),
    centralOffset: localOffset,
    centralSize,
    eocdOffset: localOffset + centralSize,
  };
}

function buildZip64Extra(values: bigint[], prefixExtra = Buffer.alloc(0)): Buffer {
  const field = Buffer.alloc(4 + values.length * 8);
  field.writeUInt16LE(ZIP64_EXTRA_ID, 0);
  field.writeUInt16LE(values.length * 8, 2);
  values.forEach((value, index) => {
    field.writeBigUInt64LE(value, 4 + index * 8);
  });
  return Buffer.concat([prefixExtra, field]);
}

test("readBoundedArchive accepts exact maxBytes, rejects maxBytes + 1 before reading, and propagates fs errors", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "codex-zip-reader-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const emptyFile = join(dir, "empty.zip");
  await writeFile(emptyFile, Buffer.alloc(0));
  assert.deepEqual(await readBoundedArchive(emptyFile, 0), Buffer.alloc(0));

  const payload = Buffer.alloc(64, 0x41);
  const filePath = join(dir, "exact.zip");
  await writeFile(filePath, payload);
  assert.deepEqual(await readBoundedArchive(filePath, 64), payload);
  await assert.rejects(readBoundedArchive(filePath, 63), /archive exceeds 63 bytes/u);

  // Confirm stat rejects oversized archives before handle.read allocates or reads them.
  const hookPath = join(dir, "no-read-hook.mjs");
  await writeFile(
    hookPath,
    `import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const realOpen = fsp.open;
fsp.open = async (target, ...rest) => {
  if (!String(target).endsWith("exact.zip")) return realOpen(target, ...rest);
  return {
    stat: async () => ({ size: 65 }),
    read: async () => {
      console.error("UNEXPECTED_READ");
      return { bytesRead: 0 };
    },
    close: async () => {
      console.error("HANDLE_CLOSED");
    },
  };
};
syncBuiltinESMExports();
`,
    "utf8",
  );
  const readerUrl = pathToFileURL(join(process.cwd(), "scripts", "zip-reader.mjs")).href;
  const check = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(hookPath).href,
      "--input-type=module",
      "-e",
      `import { readBoundedArchive } from ${JSON.stringify(readerUrl)};
try {
  await readBoundedArchive(${JSON.stringify(filePath)}, 64);
  process.exit(2);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
}`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stderr, /archive exceeds 64 bytes/u);
  assert.match(check.stderr, /HANDLE_CLOSED/u);
  assert.doesNotMatch(check.stderr, /UNEXPECTED_READ/u);

  await assert.rejects(readBoundedArchive(join(dir, "missing.zip"), 64), (error: NodeJS.ErrnoException) => {
    assert.equal(error.code, "ENOENT");
    return true;
  });

  await assert.rejects(readBoundedArchive(dir, 1024 * 1024), (error: NodeJS.ErrnoException) => {
    assert.match(String(error.code), /^(EISDIR|EPERM|EACCES|EINVAL)$/u);
    return true;
  });
});

test("findEndOfCentralDirectory finds valid EOCD records and rejects malformed or multi-disk trailers", () => {
  const withoutComment = buildZip([{ name: "a.txt", data: Buffer.from("hello") }]);
  assert.equal(findEndOfCentralDirectory(withoutComment.archive), withoutComment.eocdOffset);

  const decoy = Buffer.alloc(30);
  decoy.writeUInt32LE(EOCD_SIGNATURE, 0);
  const withComment = buildZip([{ name: "a.txt", data: Buffer.from("hello") }], { comment: decoy });
  assert.equal(findEndOfCentralDirectory(withComment.archive), withComment.eocdOffset);

  const maxComment = buildZip([{ name: "a.txt", data: Buffer.from("ok") }], {
    comment: Buffer.alloc(65_535, 0x20),
  });
  assert.equal(findEndOfCentralDirectory(maxComment.archive), maxComment.eocdOffset);

  const invalidCases: Array<[string, Buffer]> = [
    ["non-zero disk", buildZip([{ name: "a.txt", data: Buffer.from("ok") }], { disk: 1 }).archive],
    ["non-zero central disk", buildZip([{ name: "a.txt", data: Buffer.from("ok") }], { centralDisk: 1 }).archive],
    [
      "mismatched entry counts",
      buildZip([{ name: "a.txt", data: Buffer.from("ok") }], { diskEntries: 2, totalEntries: 1 }).archive,
    ],
    [
      "comment length shorter than trailing bytes",
      buildZip([{ name: "a.txt", data: Buffer.from("ok") }], {
        comment: Buffer.from("abcd"),
        commentLengthOverride: 2,
      }).archive,
    ],
    [
      "comment length longer than trailing bytes",
      buildZip([{ name: "a.txt", data: Buffer.from("ok") }], {
        comment: Buffer.from("ab"),
        commentLengthOverride: 5,
      }).archive,
    ],
    [
      "centralOffset out of bounds",
      buildZip([{ name: "a.txt", data: Buffer.from("ok") }], { centralOffsetOverride: 9999 }).archive,
    ],
    [
      "centralSize out of bounds",
      buildZip([{ name: "a.txt", data: Buffer.from("ok") }], { centralSizeOverride: 1 }).archive,
    ],
    ["missing signature", Buffer.alloc(64, 0x00)],
    ["buffer shorter than EOCD", Buffer.alloc(21, 0x50)],
    ["empty buffer", Buffer.alloc(0)],
  ];

  for (const [label, archive] of invalidCases) {
    assert.throws(() => findEndOfCentralDirectory(archive), /ZIP end-of-central-directory record not found/u, label);
  }
});

test("readCentralDirectory parses stored/deflated entries, name encodings, modes, and rejects invalid metadata", () => {
  const utf8Name = Buffer.from("café.txt", "utf8");
  const latin1Name = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]);
  const storedData = Buffer.from("stored-data");
  const deflatedData = Buffer.from("deflated-data-repeated-repeated-repeated");
  const { archive } = buildZip([
    { name: utf8Name, data: storedData, method: 0, flags: 0x800, mode: 0o100644 },
    { name: latin1Name, data: deflatedData, method: 8, flags: 0, mode: 0o100755 },
  ]);

  const entries = readCentralDirectory(archive);
  assert.equal(entries.length, 2);

  assert.equal(entries[0]!.name, "café.txt");
  assert.deepEqual(entries[0]!.nameBytes, utf8Name);
  assert.equal(entries[0]!.flags, 0x800);
  assert.equal(entries[0]!.method, 0);
  assert.equal(entries[0]!.expectedCrc, crc32(storedData));
  assert.equal(entries[0]!.compressedSize, storedData.length);
  assert.equal(entries[0]!.uncompressedSize, storedData.length);
  assert.equal(entries[0]!.localOffset, 0);
  assert.equal(entries[0]!.mode, 0o100644);

  const compressedLen = deflateRawSync(deflatedData).length;
  assert.equal(entries[1]!.name, "café.txt");
  assert.deepEqual(entries[1]!.nameBytes, latin1Name);
  assert.equal(entries[1]!.flags, 0);
  assert.equal(entries[1]!.method, 8);
  assert.equal(entries[1]!.expectedCrc, crc32(deflatedData));
  assert.equal(entries[1]!.compressedSize, compressedLen);
  assert.equal(entries[1]!.uncompressedSize, deflatedData.length);
  assert.equal(entries[1]!.localOffset, 30 + utf8Name.length + storedData.length);
  assert.equal(entries[1]!.mode, 0o100755);

  const rawUtf8WithoutFlag = buildZip([{ name: utf8Name, data: Buffer.from("x"), flags: 0 }]).archive;
  assert.equal(readCentralDirectory(rawUtf8WithoutFlag)[0]!.name, "cafÃ©.txt");

  assert.throws(() => readCentralDirectory(archive, { maxArchiveBytes: 10 }), /archive exceeds 10 bytes/u);
  assert.throws(() => readCentralDirectory(archive, { maxEntries: 1 }), /invalid ZIP central directory bounds/u);

  for (const [label, eocdOverride] of [
    ["ZIP64 entry count marker", { diskEntries: 0xffff, totalEntries: 0xffff }],
    ["ZIP64 central size marker", { centralSizeOverride: 0xffffffff }],
    ["ZIP64 central offset marker", { centralOffsetOverride: 0xffffffff }],
  ] as const) {
    const zip64Archive = buildZip([{ name: "a.txt", data: Buffer.from("ok") }], eocdOverride).archive;
    assert.throws(() => readCentralDirectory(zip64Archive), /ZIP64 archives are not supported/u, label);
  }

  const badSigBuilt = buildZip([{ name: "a.txt", data: Buffer.from("ok"), centralSignature: 0x02014b51 }]).archive;
  assert.throws(() => readCentralDirectory(badSigBuilt), /invalid ZIP central directory entry/u);

  const truncatedHeader = buildZip([], { extraCentralBytes: Buffer.alloc(10) }).archive;
  truncatedHeader.writeUInt16LE(1, truncatedHeader.length - 14);
  truncatedHeader.writeUInt16LE(1, truncatedHeader.length - 12);
  assert.throws(() => readCentralDirectory(truncatedHeader), /invalid ZIP central directory entry/u);

  const overflowEntry = buildZip([{ name: "a.txt", data: Buffer.from("ok"), centralComment: Buffer.alloc(1) }]).archive;
  const overflowEocd = findEndOfCentralDirectory(overflowEntry);
  const centralStart = overflowEntry.readUInt32LE(overflowEocd + 16);
  // Inflate commentLength in the central header so nextOffset exceeds centralEnd.
  overflowEntry.writeUInt16LE(100, centralStart + 32);
  assert.throws(() => readCentralDirectory(overflowEntry), /invalid ZIP entry bounds/u);

  const trailingCentralBytes = buildZip([], { extraCentralBytes: Buffer.from([0x00]) }).archive;
  assert.throws(() => readCentralDirectory(trailingCentralBytes), /ZIP central directory size mismatch/u);

  const extraPrefix = Buffer.alloc(6);
  extraPrefix.writeUInt16LE(0x5455, 0);
  extraPrefix.writeUInt16LE(2, 2);
  extraPrefix.writeUInt16LE(0x0102, 4);
  const validZip64Extra = buildZip64Extra([5n, 5n, 0n], extraPrefix);
  const withZip64 = buildZip([
    {
      name: "z.txt",
      data: Buffer.from("hello"),
      uncompressedSizeOverride: 0xffffffff,
      compressedSizeOverride: 0xffffffff,
      localOffsetOverride: 0xffffffff,
      centralExtra: validZip64Extra,
    },
  ]).archive;
  const zip64Entry = readCentralDirectory(withZip64)[0]!;
  assert.equal(zip64Entry.uncompressedSize, 5);
  assert.equal(zip64Entry.compressedSize, 5);
  assert.equal(zip64Entry.localOffset, 0);

  const badExtraBounds = Buffer.alloc(4);
  badExtraBounds.writeUInt16LE(0x5455, 0);
  badExtraBounds.writeUInt16LE(10, 2);
  assert.throws(
    () =>
      readCentralDirectory(
        buildZip([
          {
            name: "z.txt",
            data: Buffer.from("hello"),
            uncompressedSizeOverride: 0xffffffff,
            centralExtra: badExtraBounds,
          },
        ]).archive,
      ),
    /invalid ZIP extra field bounds/u,
  );

  const missingZip64 = buildZip([
    {
      name: "z.txt",
      data: Buffer.from("hello"),
      uncompressedSizeOverride: 0xffffffff,
    },
  ]).archive;
  assert.throws(() => readCentralDirectory(missingZip64), /missing ZIP64 extra field/u);

  const truncatedZip64 = Buffer.alloc(8);
  truncatedZip64.writeUInt16LE(ZIP64_EXTRA_ID, 0);
  truncatedZip64.writeUInt16LE(4, 2);
  assert.throws(
    () =>
      readCentralDirectory(
        buildZip([
          {
            name: "z.txt",
            data: Buffer.from("hello"),
            uncompressedSizeOverride: 0xffffffff,
            centralExtra: truncatedZip64,
          },
        ]).archive,
      ),
    /incomplete ZIP64 extra field/u,
  );

  const unsafeZip64 = buildZip([
    {
      name: "z.txt",
      data: Buffer.from("hello"),
      uncompressedSizeOverride: 0xffffffff,
      centralExtra: buildZip64Extra([9_007_199_254_740_992n]),
    },
  ]).archive;
  assert.throws(() => readCentralDirectory(unsafeZip64), /ZIP64 value exceeds the safe integer range/u);
});

test("extractZipEntry extracts valid entries and enforces security, budget, header, and integrity checks", () => {
  const storedPayload = Buffer.from("plain-bytes");
  const emptyPayload = Buffer.alloc(0);
  const deflatedPayload = Buffer.from("a".repeat(1024));
  const valid = buildZip([
    { name: "stored.txt", data: storedPayload, method: 0 },
    { name: "empty.txt", data: emptyPayload, method: 0 },
    { name: "deflated.txt", data: deflatedPayload, method: 8 },
  ]).archive;
  const [storedEntry, emptyEntry, deflatedEntry] = readCentralDirectory(valid);
  assert.deepEqual(extractZipEntry(valid, storedEntry!), storedPayload);
  assert.deepEqual(extractZipEntry(valid, emptyEntry!), emptyPayload);
  assert.deepEqual(extractZipEntry(valid, deflatedEntry!, "deflated.txt", { remainingBudget: 1024 }), deflatedPayload);
  assert.deepEqual(
    extractZipEntry(valid, deflatedEntry!, "deflated.txt", { maxEntryBytes: 1024, remainingBudget: 2048 }),
    deflatedPayload,
  );

  assert.throws(
    () =>
      extractZipEntry(valid, deflatedEntry!, "bomb.txt", {
        maxEntryBytes: 2048,
        remainingBudget: 1023,
      }),
    /Cannot create a Buffer larger than 1023 bytes/u,
  );
  assert.throws(
    () =>
      extractZipEntry(valid, { ...deflatedEntry!, uncompressedSize: 10 }, "bomb-max-entry.txt", {
        maxEntryBytes: 100,
        remainingBudget: 2048,
      }),
    /Cannot create a Buffer larger than 100 bytes/u,
  );

  const encrypted = buildZip([{ name: "secret.txt", data: Buffer.from("x"), flags: 1 }]).archive;
  const [encryptedEntry] = readCentralDirectory(encrypted);
  assert.throws(
    () => extractZipEntry(encrypted, encryptedEntry!, "safe-secret"),
    /safe-secret: encrypted ZIP entries are not supported/u,
  );

  assert.throws(
    () => extractZipEntry(valid, storedEntry!, "too-big-compressed", { maxArchiveBytes: 2 }),
    /too-big-compressed: ZIP entry is too large to audit safely/u,
  );
  assert.throws(
    () => extractZipEntry(valid, storedEntry!, "too-big-uncompressed", { maxEntryBytes: 2 }),
    /too-big-uncompressed: ZIP entry is too large to audit safely/u,
  );

  const unsupported = buildZip([{ name: "bzip.bin", data: Buffer.from("x"), method: 9 }]).archive;
  const [unsupportedEntry] = readCentralDirectory(unsupported);
  assert.throws(
    () => extractZipEntry(unsupported, unsupportedEntry!, "bzip.bin"),
    /bzip\.bin: unsupported ZIP compression method 9/u,
  );

  const badLocalSig = buildZip([{ name: "a.txt", data: Buffer.from("x"), localSignature: 0x04034b51 }]).archive;
  const [badLocalSigEntry] = readCentralDirectory(badLocalSig);
  assert.throws(() => extractZipEntry(badLocalSig, badLocalSigEntry!, "a.txt"), /a\.txt: invalid ZIP local header/u);
  assert.throws(
    () => extractZipEntry(valid, { ...storedEntry!, localOffset: valid.length - 10 }, "trunc.txt"),
    /trunc\.txt: invalid ZIP local header/u,
  );

  const badDataBounds = buildZip([
    { name: "a.txt", data: Buffer.from("hello"), localExtraLengthOverride: 10_000 },
  ]).archive;
  const [badDataBoundsEntry] = readCentralDirectory(badDataBounds);
  assert.throws(() => extractZipEntry(badDataBounds, badDataBoundsEntry!, "a.txt"), /a\.txt: invalid ZIP data bounds/u);

  for (const [label, override] of [
    ["local flags mismatch", { localFlags: 0x800 }],
    ["local method mismatch", { localMethod: 8 }],
    ["local name mismatch", { localName: Buffer.from("b.txt") }],
  ] as const) {
    const mismatch = buildZip([
      { name: "a.txt", data: Buffer.from("hello"), method: 0, flags: 0, ...override },
    ]).archive;
    const [mismatchEntry] = readCentralDirectory(mismatch);
    assert.throws(
      () => extractZipEntry(mismatch, mismatchEntry!, "a.txt"),
      /a\.txt: ZIP local and central headers disagree/u,
      label,
    );
  }

  const sizeMismatch = buildZip([{ name: "a.txt", data: Buffer.from("hello"), uncompressedSizeOverride: 4 }]).archive;
  const [sizeMismatchEntry] = readCentralDirectory(sizeMismatch);
  assert.throws(() => extractZipEntry(sizeMismatch, sizeMismatchEntry!, "a.txt"), /a\.txt: ZIP entry size mismatch/u);

  const badCrc = buildZip([{ name: "a.txt", data: Buffer.from("hello"), crcOverride: 0xdeadbeef }]).archive;
  const [badCrcEntry] = readCentralDirectory(badCrc);
  assert.throws(() => extractZipEntry(badCrc, badCrcEntry!, "a.txt"), /a\.txt: ZIP entry CRC-32 mismatch/u);
});
