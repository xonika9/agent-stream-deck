import type { TaskSource, TaskSourceName, TaskSourceSet } from "./types.js";

export const TASK_SOURCE_NAMES: readonly TaskSourceName[] = ["Codex", "OpenCode", "T3 Code"];

function isTaskSourceName(value: unknown): value is TaskSourceName {
  return value === "Codex" || value === "OpenCode" || value === "T3 Code";
}

export function parseTaskSource(value: unknown): TaskSource {
  if (value === "Both") return "All";
  return value === "OpenCode" || value === "T3 Code" || value === "All" ? value : "Codex";
}

/**
 * Selected task sources. A present `taskSources` array wins; otherwise the legacy value applies.
 * When a platform is supplied, only macOS keeps combinations; other platforms support Codex only.
 */
export function parseTaskSources(settings: unknown, platform?: NodeJS.Platform): TaskSourceSet {
  const record =
    settings !== null && typeof settings === "object" && !Array.isArray(settings)
      ? (settings as Record<string, unknown>)
      : {};
  const raw = record.taskSources;
  let selected: TaskSourceSet;
  if (raw !== undefined) {
    if (!Array.isArray(raw)) return new Set<TaskSourceName>(["Codex"]);
    const names = new Set(raw.filter(isTaskSourceName));
    const ordered = taskSourceNames(names);
    selected = new Set<TaskSourceName>(ordered.length > 0 ? ordered : (["Codex"] as const));
  } else {
    const legacy = parseTaskSource(record.taskSource);
    selected = legacy === "All" ? new Set<TaskSourceName>(TASK_SOURCE_NAMES) : new Set<TaskSourceName>([legacy]);
  }
  return platform !== undefined && platform !== "darwin" ? new Set<TaskSourceName>(["Codex"]) : selected;
}

export function taskSourceNames(sources: TaskSourceSet): TaskSourceName[] {
  return TASK_SOURCE_NAMES.filter((name) => sources.has(name));
}

export function taskSourcesEqual(a: TaskSourceSet, b: TaskSourceSet): boolean {
  return a.size === b.size && TASK_SOURCE_NAMES.every((name) => a.has(name) === b.has(name));
}

export function usesActiveQueue(sources: TaskSourceSet, codexPreference: boolean): boolean {
  return sources.has("OpenCode") || sources.has("T3 Code") || codexPreference;
}

export function shouldCollectOpenCode(sources: TaskSourceSet, platform: NodeJS.Platform): boolean {
  return platform === "darwin" && sources.has("OpenCode");
}

export function selectTaskCandidates<T>(
  sources: TaskSourceSet,
  codex: readonly T[],
  openCode: readonly T[],
  t3Code: readonly T[] = [],
): T[] {
  return [
    ...(sources.has("Codex") ? codex : []),
    ...(sources.has("OpenCode") ? openCode : []),
    ...(sources.has("T3 Code") ? t3Code : []),
  ];
}
