import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageSnapshot, UsageWindow } from "#agents";
import { usageWindowKind } from "./usage.js";

const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const CODEX_BAR_FRESH_MS = 5 * 60 * 1_000;
const FUTURE_SKEW_MS = 60_000;
const CACHE_LIMIT = 8;

interface SnapshotEntry {
  observedAt: number;
  windows: UsageWindow[];
}

interface SnapshotFileSignature {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface SnapshotCacheEntry extends SnapshotFileSignature {
  entries: SnapshotEntry[];
}

const snapshotCache = new Map<string, SnapshotCacheEntry>();

export function codexBarSnapshotCandidates(home = homedir()): string[] {
  return [
    join(home, "Library", "Group Containers", "Y5PE65HELJ.com.steipete.codexbar", "widget-snapshot.json"),
    join(home, "Library", "Group Containers", "group.com.steipete.codexbar", "widget-snapshot.json"),
    join(home, "Library", "Application Support", "CodexBar", "widget-snapshot.json"),
  ];
}

export async function readCodexBarUsage(
  candidates = codexBarSnapshotCandidates(),
  now = Date.now(),
): Promise<UsageSnapshot | undefined> {
  const snapshots = await Promise.all(candidates.map((path) => readCandidate(path, now)));
  return snapshots
    .filter((value): value is UsageSnapshot => value != null)
    .sort((left, right) => right.observedAt - left.observedAt)[0];
}

async function readCandidate(path: string, now: number): Promise<UsageSnapshot | undefined> {
  const noFollow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
  const nonBlocking = "O_NONBLOCK" in constants ? constants.O_NONBLOCK : 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | noFollow | nonBlocking);
    const metadata = await handle.stat();
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (!validSnapshotMetadata(metadata, uid)) {
      snapshotCache.delete(path);
      return;
    }
    const cached = snapshotCache.get(path);
    let entries: SnapshotEntry[];
    if (cached && sameFileSignature(cached, metadata)) {
      entries = cached.entries;
    } else {
      const buffer = Buffer.alloc(metadata.size);
      const { bytesRead } = await handle.read(buffer, 0, metadata.size, 0);
      const after = await handle.stat();
      if (bytesRead !== metadata.size || !validSnapshotMetadata(after, uid) || !sameFileSignature(metadata, after)) {
        snapshotCache.delete(path);
        return;
      }
      const value = JSON.parse(buffer.toString("utf8")) as unknown;
      entries = projectCodexBarEntries(value);
      rememberProjection(path, {
        dev: after.dev,
        ino: after.ino,
        size: after.size,
        mtimeMs: after.mtimeMs,
        ctimeMs: after.ctimeMs,
        entries,
      });
    }
    return selectNewestEntry(entries, now);
  } catch {
    snapshotCache.delete(path);
    return;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function validSnapshotMetadata(metadata: Stats, uid: number | undefined): boolean {
  return (
    metadata.isFile() &&
    metadata.size > 0 &&
    metadata.size <= MAX_SNAPSHOT_BYTES &&
    (uid == null || metadata.uid === uid) &&
    (metadata.mode & 0o022) === 0
  );
}

function sameFileSignature(left: SnapshotFileSignature, right: SnapshotFileSignature): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

function rememberProjection(path: string, entry: SnapshotCacheEntry): void {
  snapshotCache.delete(path);
  snapshotCache.set(path, entry);
  if (snapshotCache.size > CACHE_LIMIT) {
    const oldest = snapshotCache.keys().next();
    if (!oldest.done) snapshotCache.delete(oldest.value);
  }
}

function projectCodexBarEntries(value: unknown): SnapshotEntry[] {
  if (!record(value) || !Array.isArray(value.entries)) return [];
  return value.entries.flatMap((entry) => {
    if (!record(entry) || !isCodexProvider(entry.provider)) return [];
    const observedAt = dateMillis(entry.updatedAt);
    if (observedAt == null) return [];
    const rows = Array.isArray(entry.usageRows) ? entry.usageRows : [];
    const rowWindows = rows.flatMap((row, index) => parseUsageRow(row, index));
    const fallbackWindows = [entry.primary, entry.secondary, entry.tertiary].flatMap((window, index) =>
      parseWindow(window, `window-${index}`),
    );
    const windows = deduplicateWindows(rowWindows.length ? rowWindows : fallbackWindows);
    return windows.length ? [{ observedAt, windows }] : [];
  });
}

function selectNewestEntry(entries: SnapshotEntry[], now: number): UsageSnapshot | undefined {
  const newest = entries
    .filter((entry) => entry.observedAt <= now + FUTURE_SKEW_MS && now - entry.observedAt <= CODEX_BAR_FRESH_MS)
    .sort((left, right) => right.observedAt - left.observedAt)[0];
  return newest
    ? {
        windows: newest.windows.map((window) => ({ ...window })),
        observedAt: newest.observedAt,
        resetCreditsAvailable: null,
        resetCreditsApplicable: null,
      }
    : undefined;
}

function parseUsageRow(value: unknown, index: number): UsageWindow[] {
  if (!record(value)) return [];
  const id = boundedString(value.id, 64) ?? `row-${index}`;
  if (record(value.window)) return parseWindow(value.window, id, finitePercent(value.percentLeft));
  const remaining = finitePercent(value.percentLeft);
  if (remaining == null) return [];
  return [
    {
      id,
      kind: "other",
      usedPercent: 100 - remaining,
      remainingPercent: remaining,
      windowDurationMins: null,
      resetsAt: null,
    },
  ];
}

function parseWindow(value: unknown, id: string, rowRemaining?: number): UsageWindow[] {
  if (!record(value)) return [];
  const duration = finiteNonNegative(value.windowMinutes);
  const used = finitePercent(value.usedPercent);
  const remaining = rowRemaining ?? (used == null ? undefined : 100 - used);
  if (remaining == null) return [];
  return [
    {
      id,
      kind: usageWindowKind(duration),
      usedPercent: rowRemaining == null ? used! : 100 - remaining,
      remainingPercent: remaining,
      windowDurationMins: duration,
      resetsAt: dateMillis(value.resetsAt),
    },
  ];
}

function deduplicateWindows(windows: UsageWindow[]): UsageWindow[] {
  const result = new Map<string, UsageWindow>();
  for (const window of windows) {
    const key = window.kind === "other" ? `other:${window.id}` : window.kind;
    if (!result.has(key)) result.set(key, window);
  }
  const unique = [...result.values()];
  const recognized = unique.filter((window) => window.kind === "five-hour" || window.kind === "weekly").length;
  let others = 8 - recognized;
  return unique.filter((window) => {
    if (window.kind === "five-hour" || window.kind === "weekly") return true;
    if (others <= 0) return false;
    others--;
    return true;
  });
}

function isCodexProvider(value: unknown): boolean {
  if (value === "codex") return true;
  return record(value) && (value.id === "codex" || value.rawValue === "codex");
}

function dateMillis(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0)
    return value < 10_000_000_000 ? value * 1_000 : value;
  if (typeof value !== "string" || value.length > 64) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function finitePercent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
