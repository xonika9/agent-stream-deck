import type {
  CodexHost,
  HostHealth,
  HostSnapshot,
  T3UsageSource,
  ThemeMode,
  UsageLimitMode,
  UsageSnapshot,
  UsageSource,
  UsageWindow,
  UsageWindowKind,
} from "#agents";

export type AccountUsageSource = {
  health: HostHealth;
  usage?: UsageSnapshot;
  theme?: ThemeMode;
};

export const FIVE_HOUR_MINUTES = 5 * 60;
export const WEEKLY_MINUTES = 7 * 24 * 60;

export function usageWindowKind(minutes: number | null): UsageWindowKind {
  if (minutes != null && Math.abs(minutes - FIVE_HOUR_MINUTES) <= 1) return "five-hour";
  if (minutes != null && Math.abs(minutes - WEEKLY_MINUTES) <= 1) return "weekly";
  return "other";
}

export function selectUsageWindow(usage: UsageSnapshot | undefined, mode: UsageLimitMode): UsageWindow | undefined {
  const windows = usage?.windows ?? [];
  if (mode !== "auto") return windows.find((window) => window.kind === mode);
  return (
    windows.find((window) => window.kind === "five-hour") ??
    windows.find((window) => window.kind === "weekly") ??
    [...windows].sort(
      (left, right) =>
        (left.windowDurationMins ?? Number.MAX_SAFE_INTEGER) - (right.windowDurationMins ?? Number.MAX_SAFE_INTEGER),
    )[0]
  );
}

export type UsageOverviewWindow = Exclude<UsageWindowKind, "other">;

const CODEX_MODES: UsageLimitMode[] = ["auto", "five-hour", "weekly"];

const MODES_BY_SOURCE: Record<UsageSource, UsageLimitMode[]> = {
  "codex-auto": CODEX_MODES,
  "codex-bar": CODEX_MODES,
  "codex-app": CODEX_MODES,
  "t3-codex": CODEX_MODES,
  "t3-claude": ["auto", "five-hour", "weekly", "weekly-fable"],
  "t3-opencode": ["auto", "five-hour", "weekly", "monthly"],
  "t3-antigravity": ["auto", "five-hour", "weekly", "five-hour-shared", "weekly-shared"],
};

const USAGE_LABELS: Record<UsageWindowKind, string> = {
  "five-hour": "5H",
  weekly: "W",
  "weekly-fable": "FBL",
  monthly: "M",
  "five-hour-shared": "C5H",
  "weekly-shared": "CW",
  other: "LIMIT",
};

export function isT3UsageSource(source: UsageSource): source is T3UsageSource {
  return source === "t3-codex" || source === "t3-claude" || source === "t3-opencode" || source === "t3-antigravity";
}

export function parseUsageSource(value: unknown, platform: string = process.platform): UsageSource {
  if (platform === "win32") return "codex-auto";
  return typeof value === "string" && Object.hasOwn(MODES_BY_SOURCE, value) ? (value as UsageSource) : "codex-auto";
}

export function parseUsageLimitMode(value: unknown, source: UsageSource = "codex-auto"): UsageLimitMode {
  const allowed = MODES_BY_SOURCE[source] ?? CODEX_MODES;
  return allowed.includes(value as UsageLimitMode) ? (value as UsageLimitMode) : "auto";
}

export function parseUsageBarWindow(value: unknown, fallback: UsageOverviewWindow): UsageOverviewWindow {
  return typeof value === "string" && value !== "other" && Object.hasOwn(USAGE_LABELS, value)
    ? (value as UsageOverviewWindow)
    : fallback;
}

export type UsageOverviewLayout = "bars" | "rings" | "split";

export function parseUsageOverviewLayout(value: unknown): UsageOverviewLayout {
  return value === "rings" || value === "split" ? value : "bars";
}

export type UsageKeySettings = {
  source: UsageSource;
  mode: UsageLimitMode;
  topWindow: UsageOverviewWindow;
  bottomWindow: UsageOverviewWindow;
  showRemaining: boolean;
  overviewLayout: UsageOverviewLayout;
};

export function parseUsageSettings(settings: unknown, platform: string = process.platform): UsageKeySettings {
  const record: Record<string, unknown> =
    typeof settings === "object" && settings !== null && !Array.isArray(settings)
      ? (settings as Record<string, unknown>)
      : {};
  const source = parseUsageSource(record.source, platform);
  return {
    source,
    mode: parseUsageLimitMode(record.mode, source),
    topWindow: parseUsageBarWindow(record.topWindow, "five-hour"),
    bottomWindow: parseUsageBarWindow(record.bottomWindow, "weekly"),
    showRemaining: record.showRemaining === true,
    overviewLayout: parseUsageOverviewLayout(record.overviewLayout),
  };
}

export function usageLabel(kind: UsageWindowKind): string {
  return USAGE_LABELS[kind];
}

export function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

export function usageTheme(source: AccountUsageSource): ThemeMode {
  return source.theme ?? "light";
}

export function composeMacUsage(
  codexBar: UsageSnapshot | undefined,
  bridge: UsageSnapshot | undefined,
  source: UsageSource = "codex-auto",
): UsageSnapshot | undefined {
  if (source === "codex-app") return bridgeWindows(bridge);
  if (source === "codex-bar") {
    if (codexBar) return withBridgeCredits(codexBar, bridge);
    return resetCreditsOnly(bridge);
  }
  if (codexBar) return withBridgeCredits(codexBar, bridge);
  return bridgeWindows(bridge) ?? resetCreditsOnly(bridge);
}

function withBridgeCredits(codexBar: UsageSnapshot, bridge: UsageSnapshot | undefined): UsageSnapshot {
  return {
    ...codexBar,
    resetCreditsAvailable: bridge?.resetCreditsAvailable ?? null,
    resetCreditsApplicable: bridge?.resetCreditsApplicable ?? null,
  };
}

function bridgeWindows(bridge: UsageSnapshot | undefined): UsageSnapshot | undefined {
  return bridge && bridge.windows.length > 0 ? bridge : undefined;
}

function resetCreditsOnly(bridge: UsageSnapshot | undefined): UsageSnapshot | undefined {
  if (!bridge || (bridge.resetCreditsAvailable == null && bridge.resetCreditsApplicable == null)) return;
  return {
    windows: [],
    observedAt: bridge.observedAt,
    resetCreditsAvailable: bridge.resetCreditsAvailable,
    resetCreditsApplicable: bridge.resetCreditsApplicable,
  };
}

export function selectAccountUsage(
  localHost: CodexHost | undefined,
  localSnapshot: HostSnapshot | undefined,
  localHealth: HostHealth,
  codexBarUsage: UsageSnapshot | undefined,
  source: UsageSource = "codex-auto",
  platform: NodeJS.Platform = process.platform,
): AccountUsageSource {
  const bridgeStopped = localHealth.state === "degraded" && localHealth.reason === "codex-not-running";
  const bridgeUsage = bridgeStopped ? undefined : localSnapshot?.snapshot.usage;
  if ((localHost?.platform ?? platform) !== "darwin") {
    const localUsageHealth: HostHealth = bridgeUsage
      ? { state: "ready", changedAt: bridgeUsage.observedAt }
      : localHealth;
    return {
      health: localUsageHealth,
      usage: bridgeUsage,
      theme: localSnapshot?.snapshot.theme,
    };
  }
  const macUsage = composeMacUsage(codexBarUsage, bridgeUsage, source);
  const localUsageHealth: HostHealth =
    macUsage && macUsage.windows.length > 0
      ? { state: "ready", changedAt: macUsage.observedAt }
      : localHealth.state === "ready"
        ? { state: "degraded", reason: "snapshot-stale", changedAt: Date.now() }
        : localHealth;
  return {
    health: localUsageHealth,
    usage: macUsage,
    theme: localSnapshot?.snapshot.theme,
  };
}
