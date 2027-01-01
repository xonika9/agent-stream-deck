import { realpathSync } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, extname, isAbsolute, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractZipEntry,
  MAX_ARCHIVE_BYTES,
  MAX_ENTRY_BYTES,
  MAX_TOTAL_UNCOMPRESSED_BYTES,
  MAX_ZIP_ENTRIES,
  readBoundedArchive,
  readCentralDirectory,
} from "./zip-reader.mjs";

function defaultArtifactRoots() {
  return [
    resolve("com.xonika9.codex-deck.streamDeckPlugin"),
    resolve("release/agent-deck-launcher"),
    resolve("release/agent-deck-launcher-macos"),
  ];
}

const forbiddenFiles = new Set([
  "codex-micro-bridge.json",
  "control-target.json",
  "host.json",
  "relay-client.json",
  "relay-server.json",
  "mobile-relay-server.json",
  "mobile-local-relay-server.json",
  "mobile-local-pairing.svg",
  "relay-tunnel.pid",
  "watcher-state.json",
  "watcher-ready.json",
  "watcher.log",
  "watcher.log.1",
  "watcher.log.2",
  "watcher.log.3",
  "watcher.stderr.log",
  "t3code.json",
  "t3code-connect.lock",
  "t3code-connect.lock.reclaim",
  "opencode-identity.key",
  "opencode.settings",
  "server-runtime.json",
]);
// Interrupted atomic writes and rotated logs hold the same private data under derived names.
const forbiddenFilePatterns = [
  /^\.?(?:codex-micro-bridge|host|watcher-state|t3code)\.json\..+\.tmp$/iu,
  /^\.tmp-.+-opencode-identity\.key$/iu,
  /^watcher\.log\.previous$/iu,
  /^t3code-connect\.lock\..+$/iu,
];
const protectedKeycaps = new Set(
  "FAST APPR REJ SPLIT MIC CODEX BUG OAI TERM DWN DEL NEW NAV MAGIC DIFF PLAY GIT BRCH MRG PR PAINT LAB PARTY TIME MIND+ MIND- SETUP FOLD UPL APPS".split(
    " ",
  ),
);
function buildForbiddenText() {
  return [
    /[A-Z]:\\Users\\(?!Public\\|Default\\|tester\\)[^\\/\s]+/iu,
    /\/Users\/(?!Shared\/|tester\/)[^/\s]+/iu,
    /\b100\.(?:\d{1,3}\.){2}\d{1,3}\b(?!\/10)/u,
    ...String(process.env.CODEX_DECK_PRIVATE_MARKERS ?? "")
      .split("|")
      .filter(Boolean)
      .map((marker) => new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu")),
  ];
}
const textExtensions = new Set([
  ".cmd",
  ".command",
  ".css",
  ".html",
  ".js",
  ".json",
  ".map",
  ".md",
  ".mjs",
  ".ps1",
  ".sh",
  ".svg",
  ".txt",
]);
const archiveExtensions = new Set([".zip", ".streamdeckplugin"]);

function auditContents(path, contents, failures, forbiddenText) {
  const name = basename(path);
  if (name === ".DS_Store" || name.startsWith("._")) failures.push(`${path}: platform metadata must not be packaged`);
  if (forbiddenFiles.has(name.toLowerCase()) || forbiddenFilePatterns.some((pattern) => pattern.test(name)))
    failures.push(`${path}: private runtime state must not be packaged`);
  if (extname(name).toLowerCase() === ".svg" && protectedKeycaps.has(name.slice(0, -4).toUpperCase())) {
    failures.push(`${path}: protected Codex keycap SVG must not be packaged`);
  }
  if (!contents || !textExtensions.has(extname(name).toLowerCase()) || contents.length > 8 * 1024 * 1024) return;
  const text = contents.toString("utf8");
  for (const pattern of forbiddenText)
    if (pattern.test(text)) failures.push(`${path}: contains private setup marker ${pattern}`);
}

function safeArchivePath(name) {
  const slashName = name.replaceAll("\\", "/");
  const normalized = posix.normalize(slashName);
  if (
    !name ||
    name.includes("\0") ||
    isAbsolute(slashName) ||
    /^[A-Za-z]:\//u.test(slashName) ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    throw new Error(`unsafe archive entry path: ${JSON.stringify(name)}`);
  }
  return normalized;
}

function auditArchive(path, archive, failures, forbiddenText) {
  const entries = readCentralDirectory(archive, { maxArchiveBytes: MAX_ARCHIVE_BYTES, maxEntries: MAX_ZIP_ENTRIES });
  let declaredTotal = 0;
  let actualTotal = 0;
  for (const entry of entries) {
    const safeName = safeArchivePath(entry.name);
    if ((entry.mode & 0o170000) === 0o120000)
      failures.push(`${path}!/${safeName}: symbolic links must not be packaged`);
    if (!safeName.endsWith("/") && archiveExtensions.has(extname(safeName).toLowerCase()))
      failures.push(`${path}!/${safeName}: nested archive must not be packaged`);
    if ((entry.flags & 1) !== 0) throw new Error(`${safeName}: encrypted ZIP entries are not supported`);
    if (entry.compressedSize > MAX_ARCHIVE_BYTES || entry.uncompressedSize > MAX_ENTRY_BYTES)
      throw new Error(`${safeName}: ZIP entry is too large to audit safely`);
    declaredTotal += entry.uncompressedSize;
    if (declaredTotal > MAX_TOTAL_UNCOMPRESSED_BYTES)
      throw new Error(`archive exceeds ${MAX_TOTAL_UNCOMPRESSED_BYTES} declared uncompressed bytes`);
    const contents = extractZipEntry(archive, entry, safeName, {
      maxArchiveBytes: MAX_ARCHIVE_BYTES,
      maxEntryBytes: MAX_ENTRY_BYTES,
      remainingBudget: MAX_TOTAL_UNCOMPRESSED_BYTES - actualTotal,
    });
    actualTotal += contents.length;
    if (actualTotal > MAX_TOTAL_UNCOMPRESSED_BYTES)
      throw new Error(`archive exceeds ${MAX_TOTAL_UNCOMPRESSED_BYTES} actual uncompressed bytes`);
    if (!safeName.endsWith("/")) auditContents(`${path}!/${safeName}`, contents, failures, forbiddenText);
  }
}

async function walk(path, failures, forbiddenText) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) {
    failures.push(`${path}: symbolic links must not be packaged`);
    return;
  }
  if (info.isDirectory()) {
    for (const entry of await readdir(path)) await walk(resolve(path, entry), failures, forbiddenText);
    return;
  }
  const extension = extname(path).toLowerCase();
  if (archiveExtensions.has(extension)) {
    try {
      auditArchive(path, await readBoundedArchive(path), failures, forbiddenText);
    } catch (error) {
      failures.push(`${path}: cannot audit archive (${String(error)})`);
    }
  }
  const contents = textExtensions.has(extension) && info.size <= 8 * 1024 * 1024 ? await readFile(path) : null;
  auditContents(path, contents, failures, forbiddenText);
}

export async function auditReleaseRoots(roots = defaultArtifactRoots()) {
  const resolvedRoots = roots.map((path) => resolve(path));
  const forbiddenText = buildForbiddenText();
  const failures = [];
  for (const root of resolvedRoots) {
    try {
      await walk(root, failures, forbiddenText);
    } catch (error) {
      failures.push(`${root}: cannot audit (${String(error)})`);
    }
  }
  return failures;
}

function realpathOrResolve(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const invokedAsScript =
  process.argv[1] !== undefined &&
  realpathOrResolve(process.argv[1]) === realpathOrResolve(fileURLToPath(import.meta.url));
if (invokedAsScript) {
  const roots = process.argv.slice(2).length
    ? process.argv.slice(2).map((path) => resolve(path))
    : defaultArtifactRoots();
  const failures = await auditReleaseRoots(roots);
  if (failures.length) {
    console.error(`Release audit failed:\n${failures.map((failure) => `- ${failure}`).join("\n")}`);
    process.exit(1);
  }
  console.log(`Release audit passed for ${roots.length} artifact roots.`);
}
