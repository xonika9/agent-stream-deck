import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderRateLimitResetKey, renderUsageLimitKey, renderUsageOverviewKey } from "#stream-deck";
import type { CodexHost, HostHealth, MicroSnapshot, UsageSnapshot, UsageWindow } from "#agents";
import {
  composeMacUsage,
  parseUsageLimitMode,
  parseUsageSettings,
  parseUsageSource,
  selectAccountUsage,
  selectUsageWindow,
  usageLabel,
  usageTheme,
  usageWindowKind,
} from "#usage";

const fiveHour: UsageWindow = {
  id: "five-hour",
  kind: "five-hour",
  usedPercent: 26,
  remainingPercent: 74,
  windowDurationMins: 300,
  resetsAt: 1_800_000_000_000,
};
const weekly: UsageWindow = {
  id: "weekly",
  kind: "weekly",
  usedPercent: 88,
  remainingPercent: 12,
  windowDurationMins: 10_080,
  resetsAt: 1_800_000_000_000,
};

function usage(windows: UsageWindow[]): UsageSnapshot {
  return { windows, observedAt: Date.now(), resetCreditsAvailable: 2, resetCreditsApplicable: 1 };
}

function decode(dataUrl: string): string {
  return decodeURIComponent(dataUrl.replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
}

test("usage selection prefers 5-hour but falls back to weekly", () => {
  assert.equal(selectUsageWindow(usage([weekly]), "auto"), weekly);
  assert.equal(selectUsageWindow(usage([weekly, fiveHour]), "auto"), fiveHour);
  assert.equal(selectUsageWindow(usage([weekly, fiveHour]), "weekly"), weekly);
  assert.equal(selectUsageWindow(usage([weekly]), "five-hour"), undefined);
  assert.equal(usageWindowKind(300), "five-hour");
  assert.equal(usageWindowKind(10_080), "weekly");
  assert.equal(parseUsageLimitMode("weekly"), "weekly");
  assert.equal(parseUsageLimitMode("unexpected"), "auto");
});

test("usage window kinds tolerate one-minute offsets around standard durations", () => {
  const cases = [
    [298, "other"],
    [299, "five-hour"],
    [300, "five-hour"],
    [301, "five-hour"],
    [302, "other"],
    [10_078, "other"],
    [10_079, "weekly"],
    [10_080, "weekly"],
    [10_081, "weekly"],
    [10_082, "other"],
  ] as const;
  for (const [minutes, kind] of cases) assert.equal(usageWindowKind(minutes), kind, `${minutes} minutes`);
});

test("usage rendering falls back to light without overriding an available theme", () => {
  const health = { state: "ready", changedAt: 1 } as const;
  assert.equal(usageTheme({ health, usage: usage([weekly]) }), "light");
  assert.equal(usageTheme({ health, usage: usage([weekly]), theme: "dark" }), "dark");
});

test("macOS auto prefers CodexBar and keeps bridge reset credits", () => {
  const bridge = usage([fiveHour]);
  const codexBar = usage([weekly]);
  const combined = composeMacUsage(codexBar, bridge);
  assert.deepEqual(combined?.windows, [weekly]);
  assert.equal(combined?.resetCreditsAvailable, 2);

  const appOnly = composeMacUsage(codexBar, bridge, "codex-app");
  assert.deepEqual(appOnly?.windows, [fiveHour]);

  const barOnly = composeMacUsage(undefined, bridge, "codex-bar");
  assert.deepEqual(barOnly?.windows, []);
  assert.equal(barOnly?.resetCreditsAvailable, 2);

  assert.equal(
    composeMacUsage(undefined, {
      ...bridge,
      windows: [],
      resetCreditsAvailable: null,
      resetCreditsApplicable: null,
    }),
    undefined,
  );
});

const macHost: CodexHost = { hostId: "local", hostName: "Mac", platform: "darwin" };
const winHost: CodexHost = { hostId: "local", hostName: "Win", platform: "win32" };
const localReady: HostHealth = { state: "ready", changedAt: 1 };

function localSnapshotWith(usageValue: UsageSnapshot | undefined, platform: "darwin" | "win32" = "darwin") {
  return {
    host: platform === "darwin" ? macHost : winHost,
    snapshot: {
      slots: [],
      layout: { slots: {} },
      agentSource: "priority",
      lightingAutoOff: false,
      theme: "dark",
      usage: usageValue,
    } as unknown as MicroSnapshot,
    observedAt: 1,
  };
}

test("macOS auto falls back from CodexBar to the app bridge", () => {
  const bridge = usage([fiveHour]);
  const source = selectAccountUsage(macHost, localSnapshotWith(bridge), localReady, undefined, "codex-auto");
  assert.deepEqual(source.usage?.windows, [fiveHour]);
  assert.equal(source.health.state, "ready");
});

test("macOS auto without CodexBar or bridge shows empty and unhealthy", () => {
  const offline: HostHealth = { state: "offline", changedAt: 1 };
  const source = selectAccountUsage(macHost, undefined, offline, undefined, "codex-auto");
  assert.deepEqual(source.usage?.windows ?? [], []);
  assert.notEqual(source.health.state, "ready");
});

test("selectAccountUsage uses fallback platform when localHost is unresolved", () => {
  const connecting: HostHealth = { state: "connecting", changedAt: 1 };
  const codexBar: UsageSnapshot = {
    windows: [weekly],
    observedAt: 1_700_000_000_123,
    resetCreditsAvailable: 2,
    resetCreditsApplicable: 1,
  };
  const expectedMac = {
    health: { state: "ready", changedAt: 1_700_000_000_123 },
    usage: {
      windows: [weekly],
      observedAt: 1_700_000_000_123,
      resetCreditsAvailable: null,
      resetCreditsApplicable: null,
    },
    theme: undefined,
  };
  const expectedNonMac = {
    health: { state: "connecting", changedAt: 1 },
    usage: undefined,
    theme: undefined,
  };

  assert.deepEqual(selectAccountUsage(undefined, undefined, connecting, codexBar, "codex-auto", "darwin"), expectedMac);
  assert.deepEqual(
    selectAccountUsage(undefined, undefined, connecting, codexBar, "codex-auto", "win32"),
    expectedNonMac,
  );
  assert.deepEqual(
    selectAccountUsage(winHost, undefined, connecting, codexBar, "codex-auto", "darwin"),
    expectedNonMac,
  );
  assert.deepEqual(selectAccountUsage(macHost, undefined, connecting, codexBar, "codex-auto", "win32"), expectedMac);
});

test("codex-bar source ignores bridge windows", () => {
  const bridge = usage([fiveHour]);
  const source = selectAccountUsage(macHost, localSnapshotWith(bridge), localReady, undefined, "codex-bar");
  assert.deepEqual(source.usage?.windows, []);
});

test("codex-app source ignores CodexBar windows", () => {
  const bridge = usage([fiveHour]);
  const codexBar = usage([weekly]);
  const source = selectAccountUsage(macHost, localSnapshotWith(bridge), localReady, codexBar, "codex-app");
  assert.deepEqual(source.usage?.windows, [fiveHour]);
  assert.equal(source.health.state, "ready");
});

test("windows ignores the saved source and matches the current result", () => {
  const bridge = usage([fiveHour]);
  const snapshot = localSnapshotWith(bridge, "win32");
  const expected = selectAccountUsage(winHost, snapshot, localReady, undefined, "codex-auto");
  assert.deepEqual(expected.usage?.windows, [fiveHour]);
  assert.equal(expected.health.state, "ready");
  for (const source of ["codex-bar", "codex-app", "t3-claude"] as const)
    assert.deepEqual(selectAccountUsage(winHost, snapshot, localReady, undefined, source), expected);
  assert.equal(parseUsageSource("t3-claude", "win32"), "codex-auto");
});

test("stopped Codex drops stale bridge quota and credits while keeping the renderer theme", () => {
  const bridge = usage([fiveHour]);
  const codexBar = usage([weekly]);
  const stopped: HostHealth = { state: "degraded", reason: "codex-not-running", changedAt: 2 };
  for (const [platform, localHost] of [
    ["darwin", macHost],
    ["win32", winHost],
  ] as const) {
    const snapshot = localSnapshotWith(bridge, platform);
    const healthy = selectAccountUsage(localHost, snapshot, localReady, undefined, "codex-auto");
    assert.deepEqual(healthy.usage?.windows, [fiveHour], `${platform} shows bridge windows while ready`);
    assert.equal(healthy.usage?.resetCreditsAvailable, 2);

    const stoppedSource = selectAccountUsage(localHost, snapshot, stopped, undefined, "codex-auto");
    assert.equal(stoppedSource.usage, undefined, `${platform} hides bridge quota while stopped`);
    assert.equal(stoppedSource.health.state, "degraded");
    assert.equal(stoppedSource.health.reason, "codex-not-running");
    assert.equal(stoppedSource.theme, "dark", `${platform} keeps the renderer theme`);

    const recovered = selectAccountUsage(localHost, snapshot, localReady, undefined, "codex-auto");
    assert.deepEqual(recovered.usage?.windows, [fiveHour], `${platform} repopulates after recovery`);
    assert.equal(recovered.usage?.resetCreditsAvailable, 2);
  }

  const stoppedApp = selectAccountUsage(macHost, localSnapshotWith(bridge), stopped, codexBar, "codex-app");
  assert.equal(stoppedApp.usage, undefined, "app-only hides stale bridge windows");
  assert.equal(stoppedApp.theme, "dark");
  const stoppedBar = selectAccountUsage(macHost, localSnapshotWith(bridge), stopped, undefined, "codex-bar");
  assert.equal(stoppedBar.usage, undefined, "CodexBar-only hides stale bridge credits");
  const stoppedAuto = selectAccountUsage(macHost, localSnapshotWith(bridge), stopped, codexBar, "codex-auto");
  assert.deepEqual(stoppedAuto.usage?.windows, [weekly], "automatic keeps fresh CodexBar windows");
  assert.equal(stoppedAuto.usage?.resetCreditsAvailable, null, "automatic drops stale bridge credits");
  assert.equal(stoppedAuto.usage?.resetCreditsApplicable, null);
  assert.equal(stoppedAuto.health.state, "ready");
  assert.equal(stoppedAuto.theme, "dark");
});

test("transient bridge failures keep retained usage", () => {
  const bridge = usage([fiveHour]);
  const transient: HostHealth = { state: "degraded", reason: "local-bridge-unavailable", changedAt: 2 };
  const mac = selectAccountUsage(macHost, localSnapshotWith(bridge), transient, undefined, "codex-auto");
  assert.deepEqual(mac.usage?.windows, [fiveHour]);
  assert.equal(mac.health.state, "ready");
  const win = selectAccountUsage(winHost, localSnapshotWith(bridge, "win32"), transient, undefined, "codex-auto");
  assert.deepEqual(win.usage?.windows, [fiveHour]);
  assert.equal(win.health.state, "ready");
});

test("usage settings parse with defaults and legacy mode", () => {
  assert.deepEqual(parseUsageSettings({}), {
    source: "codex-auto",
    mode: "auto",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    showRemaining: false,
    overviewLayout: "bars",
  });
  assert.equal(parseUsageSettings({ mode: "weekly" }).mode, "weekly");
  assert.equal(parseUsageSource("t3-claude", "darwin"), "t3-claude");
  assert.equal(parseUsageSource("t3-antigravity", "darwin"), "t3-antigravity");
  assert.equal(parseUsageSettings({ source: "t3-antigravity", mode: "monthly" }, "darwin").mode, "auto");
  assert.equal(parseUsageSettings({ source: "t3-antigravity", mode: "weekly-shared" }, "darwin").mode, "weekly-shared");
  assert.equal(parseUsageSettings({ source: "t3-claude", mode: "five-hour-shared" }, "darwin").mode, "auto");
  assert.equal(parseUsageSettings({ bottomWindow: "five-hour-shared" }).bottomWindow, "five-hour-shared");
  assert.equal(parseUsageSource("bogus", "darwin"), "codex-auto");
  assert.equal(parseUsageSettings({ source: "t3-codex", mode: "weekly-fable" }, "darwin").mode, "auto");
  assert.equal(parseUsageSettings({ source: "t3-claude", mode: "weekly-fable" }, "darwin").mode, "weekly-fable");
  assert.equal(parseUsageSettings({ topWindow: "bogus", bottomWindow: "monthly" }).topWindow, "five-hour");
  assert.equal(parseUsageSettings({ topWindow: "bogus", bottomWindow: "monthly" }).bottomWindow, "monthly");
});

test("usage settings enable the remaining view only for a literal true", () => {
  assert.equal(parseUsageSettings({ showRemaining: true }).showRemaining, true);
  assert.equal(parseUsageSettings({ showRemaining: "true" }).showRemaining, false);
  assert.equal(parseUsageSettings({ showRemaining: 1 }).showRemaining, false);
  assert.equal(parseUsageSettings({}).showRemaining, false);
});

test("claude fable window is selected only by its own mode", () => {
  const sevenDay: UsageWindow = {
    id: "seven_day",
    kind: "weekly",
    usedPercent: 10,
    remainingPercent: 90,
    windowDurationMins: 10_080,
    resetsAt: null,
  };
  const fable: UsageWindow = {
    id: "seven_day_fable",
    kind: "weekly-fable",
    usedPercent: 20,
    remainingPercent: 80,
    windowDurationMins: 10_080,
    resetsAt: null,
  };
  const snapshot = usage([sevenDay, fable]);
  assert.equal(selectUsageWindow(snapshot, "weekly"), sevenDay);
  assert.equal(selectUsageWindow(snapshot, "weekly-fable"), fable);
  assert.equal(selectUsageWindow(snapshot, "monthly"), undefined);
  assert.equal(usageLabel("weekly-fable"), "FBL");
  assert.equal(usageLabel("weekly"), "W");
  assert.equal(usageLabel("monthly"), "M");
  assert.equal(usageLabel("five-hour-shared"), "C5H");
  assert.equal(usageLabel("weekly-shared"), "CW");
});

test("overview bars select their own window kind", () => {
  const snapshot = usage([fiveHour, weekly]);
  assert.equal(selectUsageWindow(snapshot, "five-hour"), fiveHour);
  assert.equal(selectUsageWindow(snapshot, "weekly"), weekly);
  assert.equal(selectUsageWindow(snapshot, "monthly"), undefined);
});

test("single usage key preserves the circular design and centers numeric weight", () => {
  const healthy = decode(renderUsageLimitKey(fiveHour, "five-hour", "dark"));
  assert.match(healthy, /data-usage-used="26"/);
  assert.match(healthy, />26<\/text>/);
  assert.match(healthy, /data-usage-percent="vector" transform="translate\(87 57\)"/);
  assert.match(healthy, />5H<\/text>/);
  assert.match(healthy, /data-usage-value="26" x="65" y="80" text-anchor="middle"/);

  const unavailable = decode(renderUsageLimitKey(undefined, "five-hour", "dark"));
  assert.match(unavailable, />—<\/text>/);
  assert.match(unavailable, />5H<\/text>/);
});

test("usage limit key shows the remaining percent and ring fill when selected", () => {
  const mostlyUsed: UsageWindow = {
    id: "five-hour",
    kind: "five-hour",
    usedPercent: 19,
    remainingPercent: 81,
    windowDurationMins: 300,
    resetsAt: 1_800_000_000_000,
  };
  const consumed = decode(renderUsageLimitKey(mostlyUsed, "five-hour", "dark"));
  assert.match(consumed, /data-usage-used="19"/);
  assert.match(consumed, />19<\/text>/);
  assert.match(consumed, /stroke-dasharray="47\.75 251\.33"/);

  const remaining = decode(renderUsageLimitKey(mostlyUsed, "five-hour", "dark", "ready", undefined, true));
  assert.match(remaining, /data-usage-remaining="81"/);
  assert.match(remaining, />81<\/text>/);
  assert.match(remaining, /stroke-dasharray="203\.58 251\.33"/);
  assert.doesNotMatch(remaining, /data-usage-used=/);
});

test("usage overview fills both bars with the remaining percent when selected", () => {
  const svg = decode(renderUsageOverviewKey(fiveHour, "5H", weekly, "W", "dark", "ready", undefined, true));
  const top = svg.slice(svg.indexOf('data-usage-window="5H"'), svg.indexOf('data-usage-window="W"'));
  const bottom = svg.slice(svg.indexOf('data-usage-window="W"'));
  assert.match(top, />74%<\/text>/);
  assert.match(top, /data-usage-remaining="74"/);
  assert.match(top, /width="71\.04"/);
  assert.match(bottom, />12%<\/text>/);
  assert.match(bottom, /data-usage-remaining="12"/);
  assert.match(bottom, /width="11\.52"/);
  assert.doesNotMatch(svg, /data-usage-used=/);
});

test("usage keys stay red at a low remaining percent in both views", () => {
  const lowRemaining: UsageWindow = {
    id: "five-hour",
    kind: "five-hour",
    usedPercent: 85,
    remainingPercent: 15,
    windowDurationMins: 300,
    resetsAt: null,
  };
  const consumed = decode(renderUsageLimitKey(lowRemaining, "five-hour", "dark"));
  const remaining = decode(renderUsageLimitKey(lowRemaining, "five-hour", "dark", "ready", undefined, true));
  assert.match(consumed, /data-usage-used="85"[^>]*stroke="#FF4B61"/);
  assert.match(remaining, /data-usage-remaining="15"[^>]*stroke="#FF4B61"/);
});

test("usage keys keep the dash without data in both views", () => {
  const consumed = decode(renderUsageLimitKey(undefined, "five-hour", "dark"));
  const remaining = decode(renderUsageLimitKey(undefined, "five-hour", "dark", "ready", undefined, true));
  assert.match(consumed, />—<\/text>/);
  assert.match(remaining, />—<\/text>/);
  assert.doesNotMatch(remaining, /data-usage-remaining=/);

  const overview = decode(renderUsageOverviewKey(undefined, "5H", undefined, "W", "dark", "ready", undefined, true));
  assert.equal(overview.match(/>—<\/text>/g)?.length, 2);
});

test("overview renders the two chosen bar windows in order", () => {
  const svg = decode(renderUsageOverviewKey(fiveHour, "5H", weekly, "W", "dark"));
  assert.match(svg, /data-usage-window="5H"/);
  assert.match(svg, /data-usage-window="W"/);
  assert.match(svg, /data-usage-used="26"/);
  assert.match(svg, /data-usage-used="88"/);
  assert.ok(svg.indexOf('data-usage-window="5H"') < svg.indexOf('data-usage-window="W"'));

  const weeklyOnly = decode(renderUsageOverviewKey(undefined, "5H", weekly, "W", "dark"));
  assert.match(weeklyOnly, /data-usage-window="5H"[\s\S]*>—<\/text>/);
  assert.match(weeklyOnly, /data-usage-window="W"[\s\S]*>88%<\/text>/);

  const fable: UsageWindow = {
    id: "seven_day_fable",
    kind: "weekly-fable",
    usedPercent: 70,
    remainingPercent: 30,
    windowDurationMins: 10_080,
    resetsAt: null,
  };
  const claude = decode(renderUsageOverviewKey(fable, "FBL", fiveHour, "5H", "dark"));
  assert.match(claude, /data-usage-window="FBL"[\s\S]*>70%<\/text>/);
  assert.match(claude, /data-usage-window="5H"[\s\S]*>26%<\/text>/);
  assert.ok(claude.indexOf('data-usage-window="FBL"') < claude.indexOf('data-usage-window="5H"'));
});

test("usage overview layout parses only the ring and split choices, otherwise bars", () => {
  assert.equal(parseUsageSettings({}).overviewLayout, "bars");
  assert.equal(parseUsageSettings({ overviewLayout: "bars" }).overviewLayout, "bars");
  assert.equal(parseUsageSettings({ overviewLayout: "rings" }).overviewLayout, "rings");
  assert.equal(parseUsageSettings({ overviewLayout: "split" }).overviewLayout, "split");
  assert.equal(parseUsageSettings({ overviewLayout: "stacked" }).overviewLayout, "bars");
  assert.equal(parseUsageSettings({ overviewLayout: true }).overviewLayout, "bars");
});

test("two rings draw both windows with their own number and label", () => {
  const svg = decode(renderUsageOverviewKey(fiveHour, "5H", weekly, "W", "dark", "ready", "t3-claude", false, "rings"));
  const top = svg.slice(svg.indexOf('data-usage-window="5H"'), svg.indexOf('data-usage-window="W"'));
  const bottom = svg.slice(svg.indexOf('data-usage-window="W"'));
  assert.match(top, /<circle cx="40" cy="70" r="24" fill="none" stroke="#45494C" stroke-width="6"\/>/);
  assert.match(bottom, /<circle cx="104" cy="70" r="24" fill="none" stroke="#45494C" stroke-width="6"\/>/);
  assert.match(
    top,
    /data-usage-used="26" cx="40" cy="70" r="24"[^>]*stroke="#35D86B"[^>]*stroke-dasharray="39\.21 150\.80"/,
  );
  assert.match(
    bottom,
    /data-usage-used="88" cx="104" cy="70" r="24"[^>]*stroke="#FF4B61"[^>]*stroke-dasharray="132\.70 150\.80"/,
  );
  assert.match(top, /<text x="40" y="78" text-anchor="middle"[^>]*font-size="21"[^>]*fill="#F2F2EF">26<\/text>/);
  assert.match(bottom, /<text x="104" y="78" text-anchor="middle"[^>]*font-size="21"[^>]*fill="#F2F2EF">88<\/text>/);
  assert.match(top, /<text x="40" y="116" text-anchor="middle"[^>]*font-size="12"[^>]*>5H<\/text>/);
  assert.match(bottom, /<text x="104" y="116" text-anchor="middle"[^>]*font-size="12"[^>]*>W<\/text>/);
  assert.match(svg, /data-provider-mark="claude" transform="translate\(23 11\) scale\(0\.6667\)"/);
  assert.equal(svg.match(/<svg[\s>]/g)?.length, 1);
});

test("split ring draws the first window on the top half and the second on the bottom half", () => {
  const svg = decode(renderUsageOverviewKey(fiveHour, "5H", weekly, "W", "dark", "ready", "t3-claude", false, "split"));
  const top = svg.slice(svg.indexOf('data-usage-window="5H"'), svg.indexOf('data-usage-window="W"'));
  const bottom = svg.slice(svg.indexOf('data-usage-window="W"'));
  assert.match(
    top,
    /<path d="M30\.23 65\.61A42 42 0 0 1 113\.77 65\.61" fill="none" stroke="#45494C" stroke-width="7" stroke-linecap="round"\/>/,
  );
  assert.match(
    bottom,
    /<path d="M113\.77 74\.39A42 42 0 0 1 30\.23 74\.39" fill="none" stroke="#45494C" stroke-width="7" stroke-linecap="round"\/>/,
  );
  assert.match(top, /data-usage-used="26" d="M30\.23 65\.61A42 42 0 0 1 44\.82 37\.98"[^>]*stroke="#35D86B"/);
  assert.match(bottom, /data-usage-used="88" d="M113\.77 74\.39A42 42 0 0 1 34\.30 88\.52"[^>]*stroke="#FF4B61"/);
  assert.match(
    top,
    /<text x="72" y="63" text-anchor="middle"[^>]*fill="#F2F2EF"><tspan font-size="11" fill-opacity="\.62" letter-spacing="1">5H<\/tspan><tspan font-size="21" dx="5">26<\/tspan><\/text>/,
  );
  assert.match(
    bottom,
    /<text x="72" y="93" text-anchor="middle"[^>]*fill="#F2F2EF"><tspan font-size="11" fill-opacity="\.62" letter-spacing="1">W<\/tspan><tspan font-size="21" dx="5">88<\/tspan><\/text>/,
  );
  assert.match(svg, /<line x1="50" y1="71" x2="94" y2="71" stroke="#F2F2EF" stroke-opacity="\.14" stroke-width="2"\/>/);
  assert.match(svg, /data-provider-mark="claude" transform="translate\(23 11\) scale\(0\.6667\)"/);
  assert.equal(svg.match(/<svg[\s>]/g)?.length, 1);
});

test("split ring keeps three-digit numbers at the same size", () => {
  const full: UsageWindow = {
    id: "five-hour",
    kind: "five-hour",
    usedPercent: 100,
    remainingPercent: 0,
    windowDurationMins: 300,
    resetsAt: null,
  };
  const svg = decode(renderUsageOverviewKey(full, "5H", weekly, "W", "dark", "ready", undefined, false, "split"));
  assert.match(svg, /<tspan font-size="21" dx="5">100<\/tspan>/);
});

test("both ring layouts fill and count the remaining percent when selected", () => {
  const rings = decode(renderUsageOverviewKey(fiveHour, "5H", weekly, "W", "dark", "ready", undefined, true, "rings"));
  const ringsTop = rings.slice(rings.indexOf('data-usage-window="5H"'), rings.indexOf('data-usage-window="W"'));
  const ringsBottom = rings.slice(rings.indexOf('data-usage-window="W"'));
  assert.match(ringsTop, /data-usage-remaining="74" cx="40" cy="70" r="24"[^>]*stroke-dasharray="111\.59 150\.80"/);
  assert.match(ringsTop, /<text x="40" y="78"[^>]*>74<\/text>/);
  assert.match(ringsBottom, /data-usage-remaining="12" cx="104" cy="70" r="24"[^>]*stroke-dasharray="18\.10 150\.80"/);
  assert.match(ringsBottom, /<text x="104" y="78"[^>]*>12<\/text>/);
  assert.doesNotMatch(rings, /data-usage-used=/);

  const split = decode(renderUsageOverviewKey(fiveHour, "5H", weekly, "W", "dark", "ready", undefined, true, "split"));
  const splitTop = split.slice(split.indexOf('data-usage-window="5H"'), split.indexOf('data-usage-window="W"'));
  const splitBottom = split.slice(split.indexOf('data-usage-window="W"'));
  assert.match(splitTop, /data-usage-remaining="74" d="M30\.23 65\.61A42 42 0 0 1 99\.18 37\.98"/);
  assert.match(splitTop, /<tspan font-size="21" dx="5">74<\/tspan>/);
  assert.match(splitBottom, /data-usage-remaining="12" d="M113\.77 74\.39A42 42 0 0 1 109\.70 88\.52"/);
  assert.match(splitBottom, /<tspan font-size="21" dx="5">12<\/tspan>/);
  assert.doesNotMatch(split, /data-usage-used=/);
});

test("zero-percent rings keep their track and number without a round-cap dot", () => {
  const zero: UsageWindow = {
    id: "five-hour",
    kind: "five-hour",
    usedPercent: 0,
    remainingPercent: 100,
    windowDurationMins: 300,
    resetsAt: null,
  };
  const limit = decode(renderUsageLimitKey(zero, "five-hour", "dark"));
  assert.match(limit, />0<\/text>/);
  assert.match(limit, /<circle cx="72" cy="70" r="40" fill="none" stroke="#45494C" stroke-width="7"\/>/);
  assert.doesNotMatch(limit, /data-usage-used="0"/);
  assert.doesNotMatch(limit, /stroke-dasharray="0/);

  const remainingZero: UsageWindow = { ...zero, usedPercent: 100, remainingPercent: 0 };
  const remaining = decode(renderUsageLimitKey(remainingZero, "five-hour", "dark", "ready", undefined, true));
  assert.match(remaining, />0<\/text>/);
  assert.match(remaining, /<circle cx="72" cy="70" r="40" fill="none" stroke="#45494C" stroke-width="7"\/>/);
  assert.doesNotMatch(remaining, /data-usage-remaining="0"/);
  assert.doesNotMatch(remaining, /stroke-dasharray="0/);

  const rings = decode(renderUsageOverviewKey(zero, "5H", zero, "W", "dark", "ready", undefined, false, "rings"));
  const ringsTop = rings.slice(rings.indexOf('data-usage-window="5H"'), rings.indexOf('data-usage-window="W"'));
  const ringsBottom = rings.slice(rings.indexOf('data-usage-window="W"'));
  for (const [label, band, cx] of [
    ["top", ringsTop, 40],
    ["bottom", ringsBottom, 104],
  ] as const) {
    assert.match(
      band,
      new RegExp(`<circle cx="${cx}" cy="70" r="24" fill="none" stroke="#45494C" stroke-width="6"/>`),
      `${label} ring keeps its track`,
    );
    assert.match(band, new RegExp(`<text x="${cx}" y="78"[^>]*>0</text>`), `${label} ring keeps its number`);
    assert.doesNotMatch(band, /data-usage-used="0"/, `${label} ring omits the zero arc`);
    assert.doesNotMatch(band, /stroke-linecap/, `${label} ring draws no rounded foreground stroke`);
  }

  const split = decode(renderUsageOverviewKey(zero, "5H", zero, "W", "dark", "ready", undefined, false, "split"));
  const splitTop = split.slice(split.indexOf('data-usage-window="5H"'), split.indexOf('data-usage-window="W"'));
  const splitBottom = split.slice(split.indexOf('data-usage-window="W"'));
  assert.match(
    splitTop,
    /<path d="M30\.23 65\.61A42 42 0 0 1 113\.77 65\.61" fill="none" stroke="#45494C" stroke-width="7" stroke-linecap="round"\/>/,
  );
  assert.match(
    splitBottom,
    /<path d="M113\.77 74\.39A42 42 0 0 1 30\.23 74\.39" fill="none" stroke="#45494C" stroke-width="7" stroke-linecap="round"\/>/,
  );
  assert.match(splitTop, /<tspan font-size="21" dx="5">0<\/tspan>/);
  assert.match(splitBottom, /<tspan font-size="21" dx="5">0<\/tspan>/);
  assert.equal(splitTop.match(/<path /g)?.length, 1, "top split ring omits the zero arc");
  assert.equal(splitBottom.match(/<path /g)?.length, 1, "bottom split ring omits the zero arc");
});

test("both ring layouts show a dash and an empty track without data", () => {
  const rings = decode(
    renderUsageOverviewKey(undefined, "5H", weekly, "W", "dark", "ready", undefined, false, "rings"),
  );
  const ringsTop = rings.slice(rings.indexOf('data-usage-window="5H"'), rings.indexOf('data-usage-window="W"'));
  assert.match(ringsTop, /<circle cx="40" cy="70" r="24" fill="none" stroke="#45494C" stroke-width="6"\/>/);
  assert.match(ringsTop, /<text x="40" y="78"[^>]*>—<\/text>/);
  assert.doesNotMatch(ringsTop, /stroke-width="6" stroke-linecap/);

  const split = decode(
    renderUsageOverviewKey(undefined, "5H", weekly, "W", "dark", "ready", undefined, false, "split"),
  );
  const splitTop = split.slice(split.indexOf('data-usage-window="5H"'), split.indexOf('data-usage-window="W"'));
  assert.match(
    splitTop,
    /<path d="M30\.23 65\.61A42 42 0 0 1 113\.77 65\.61" fill="none" stroke="#45494C" stroke-width="7" stroke-linecap="round"\/>/,
  );
  assert.match(splitTop, /<tspan font-size="21" dx="5">—<\/tspan>/);
  assert.equal(splitTop.match(/<path /g)?.length, 1);
});

test("both ring layouts take the signal colour from the remaining percent and keep numbers in the title colour", () => {
  const low: UsageWindow = {
    id: "five-hour",
    kind: "five-hour",
    usedPercent: 85,
    remainingPercent: 15,
    windowDurationMins: 300,
    resetsAt: null,
  };
  const mid: UsageWindow = {
    id: "weekly",
    kind: "weekly",
    usedPercent: 34,
    remainingPercent: 66,
    windowDurationMins: 10_080,
    resetsAt: null,
  };
  for (const layout of ["rings", "split"] as const) {
    const svg = decode(renderUsageOverviewKey(low, "5H", mid, "W", "dark", "ready", undefined, false, layout));
    const top = svg.slice(svg.indexOf('data-usage-window="5H"'), svg.indexOf('data-usage-window="W"'));
    const bottom = svg.slice(svg.indexOf('data-usage-window="W"'));
    const topNumber =
      layout === "rings"
        ? /fill="#F2F2EF">85<\/text>/
        : /fill="#F2F2EF"><tspan font-size="11"[^>]*>5H<\/tspan><tspan font-size="21" dx="5">85<\/tspan>/;
    const bottomNumber =
      layout === "rings"
        ? /fill="#F2F2EF">34<\/text>/
        : /fill="#F2F2EF"><tspan font-size="11"[^>]*>W<\/tspan><tspan font-size="21" dx="5">34<\/tspan>/;
    assert.match(top, /data-usage-used="85"[^>]*stroke="#FF4B61"/, `${layout} paints 15% remaining red`);
    assert.match(top, topNumber, `${layout} keeps the top number in the title colour`);
    assert.doesNotMatch(
      top,
      /data-usage-used="85"[^>]*stroke="#F2F2EF"/,
      `${layout} never paints the arc with the title`,
    );
    assert.match(bottom, /data-usage-used="34"[^>]*stroke="#35D86B"/, `${layout} paints 66% remaining green`);
    assert.match(bottom, bottomNumber, `${layout} keeps the bottom number in the title colour`);
  }
});

test("legacy reset counter shows credits without offering a hold action", () => {
  const svg = decode(renderRateLimitResetKey(2, "dark"));
  assert.match(svg, /data-reset-credits="2" x="72" y="78" text-anchor="middle"/);
  assert.doesNotMatch(svg, /data-reset-hold|HOLD/);
  assert.doesNotMatch(svg, /cx="106" cy="40"/);

  const available = decode(renderRateLimitResetKey(1, "dark", "ready"));
  assert.match(available, /data-reset-credits="1"/);
  assert.match(available, /stop-opacity="\.13"/);
});

const T3_BADGES = [
  ["t3-codex", "chatgpt"],
  ["t3-claude", "claude"],
  ["t3-opencode", "opencode"],
  ["t3-antigravity", "antigravity"],
] as const;

test("each t3 source shows its provider badge on both usage keys", () => {
  for (const [source, id] of T3_BADGES) {
    const ring = decode(renderUsageLimitKey(fiveHour, "five-hour", "dark", "ready", source));
    assert.match(
      ring,
      new RegExp(`<g data-provider-mark="${id}" transform="translate\\(13 11\\) scale\\(0\\.9167\\)">`),
      `${source} ring shows the ${id} badge`,
    );
    assert.match(ring, /data-usage-used="26"/);
    assert.match(ring, />5H<\/text>/);

    const overview = decode(renderUsageOverviewKey(fiveHour, "5H", weekly, "W", "dark", "ready", source));
    assert.match(
      overview,
      new RegExp(`<g data-provider-mark="${id}" transform="translate\\(23 11\\) scale\\(0\\.6667\\)">`),
      `${source} overview shows the ${id} badge`,
    );
    assert.match(overview, /data-usage-window="5H"[\s\S]*>26%<\/text>/);
    assert.match(overview, /data-usage-window="W"[\s\S]*>88%<\/text>/);
  }
});

test("codex sources stay unmarked on both usage keys", () => {
  for (const source of ["codex-auto", "codex-bar", "codex-app"] as const) {
    const ring = decode(renderUsageLimitKey(fiveHour, "five-hour", "dark", "ready", source));
    assert.doesNotMatch(ring, /data-provider-mark=/, `${source} ring has no badge`);
    const overview = decode(renderUsageOverviewKey(fiveHour, "5H", weekly, "W", "dark", "ready", source));
    assert.doesNotMatch(overview, /data-provider-mark=/, `${source} overview has no badge`);
  }
  const legacyRing = decode(renderUsageLimitKey(fiveHour, "five-hour", "dark"));
  assert.doesNotMatch(legacyRing, /data-provider-mark=/);
  const legacyOverview = decode(renderUsageOverviewKey(fiveHour, "5H", weekly, "W", "dark"));
  assert.doesNotMatch(legacyOverview, /data-provider-mark=/);
});

test("provider badges keep their own colours in light and dark themes", () => {
  const colours: Record<(typeof T3_BADGES)[number][1], string[]> = {
    chatgpt: ['fill="#FFFFFF" stroke="#8A949C"', 'fill="#000000"'],
    claude: ['fill="#D97757"', 'fill="#FFFFFF"'],
    opencode: ['fill="#15202A"', 'fill="#FFFFFF"'],
    antigravity: ['fill="#3186FF"', 'fill="#FFFFFF"'],
  };
  for (const theme of ["light", "dark"] as const) {
    for (const [source, id] of T3_BADGES) {
      const svg = decode(renderUsageLimitKey(fiveHour, "five-hour", theme, "ready", source));
      const badge = svg.match(/<g data-provider-mark="[^"]+"[\s\S]*?<\/g><\/g>/)?.[0] ?? "";
      assert.notEqual(badge, "", `${source} badge in the ${theme} theme`);
      for (const colour of colours[id]) {
        assert.ok(badge.includes(colour), `${source} badge keeps ${colour} in the ${theme} theme`);
      }
      assert.doesNotMatch(badge, /#171C20|#F2F2EF/, `${source} badge is not recoloured to the title colour`);
    }
  }
});

test("usage overview bars sit below the badge with the label always at 24", () => {
  for (const source of [undefined, "codex-bar", "t3-claude"] as const) {
    const svg = decode(renderUsageOverviewKey(fiveHour, "5H", weekly, "W", "dark", "ready", source));
    assert.match(svg, /<text x="24" y="44" fill=/, `top label at x=24 and y=44 for ${source ?? "the legacy source"}`);
    assert.match(
      svg,
      /<text x="24" y="93" fill=/,
      `bottom label at x=24 and y=93 for ${source ?? "the legacy source"}`,
    );
  }
});

test("usage actions and property inspector are packaged without official keycap artwork", async () => {
  // Source-level contract guard: verifies manifest and renderer expression fields that cannot run without Stream Deck/Codex.
  const [manifestSource, bridge, expressions] = await Promise.all([
    readFile(new URL("../static/manifest.json", import.meta.url), "utf8"),
    readFile(new URL("../src/codex/bridge.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/codex/renderer-expressions.ts", import.meta.url), "utf8"),
  ]);
  const manifest = JSON.parse(manifestSource) as {
    Actions: Array<{ UUID: string; Tooltip?: string; PropertyInspectorPath?: string }>;
  };
  const actions = new Map(manifest.Actions.map((action) => [action.UUID, action]));
  assert.equal(
    actions.get("com.xonika9.codex-deck.usage-limit")?.PropertyInspectorPath,
    "static/property-inspector/usage-limit.html",
  );
  assert.equal(
    actions.get("com.xonika9.codex-deck.usage-overview")?.PropertyInspectorPath,
    "static/property-inspector/usage-overview.html",
  );
  for (const uuid of ["com.xonika9.codex-deck.usage-limit", "com.xonika9.codex-deck.usage-overview"] as const) {
    assert.doesNotMatch(actions.get(uuid)?.Tooltip ?? "", /Codex/, `${uuid} tooltip names the provider choice`);
  }
  assert.equal(actions.has("com.xonika9.codex-deck.rate-limit-reset"), true);
  assert.doesNotMatch(bridge, /rate-limit-reset-credits\/consume/);
  assert.doesNotMatch(expressions, /rate-limit-reset-credits\/consume/);
  assert.match(expressions, /applicable_available_count/);
  assert.doesNotMatch(bridge, /profile_image_url/);
  assert.doesNotMatch(expressions, /profile_image_url/);
});

test("usage keys with a provider badge stay a single svg element that Stream Deck can draw", () => {
  const window = weekly;
  for (const source of ["t3-codex", "t3-claude", "t3-opencode", "t3-antigravity"] as const) {
    for (const url of [
      renderUsageLimitKey(window, "weekly", "light", "ready", source),
      renderUsageOverviewKey(window, "5H", window, "W", "light", "ready", source),
    ]) {
      const svg = decodeURIComponent(url);
      assert.match(svg, /data-provider-mark=/);
      assert.equal(svg.match(/<svg[\s>]/g)?.length, 1, `${source} badge is not a nested svg`);
    }
  }
});
