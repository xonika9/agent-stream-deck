import type { AgentVisualStatus, HostHealthState, ThemeMode, UsageSource, UsageWindow, UsageWindowKind } from "#agents";
import { clampPercent, usageLabel } from "#usage";
import type { UsageOverviewLayout } from "#usage";
import { providerMarkForSource, renderProviderMark } from "./provider-marks.js";

export type BuiltinIconName = "back" | "forward" | "sidebar" | "home" | "navigation";

const SIGNAL_COLORS: Record<ThemeMode, Record<AgentVisualStatus, string>> = {
  light: {
    empty: "#606B75",
    idle: "#FFFFFF",
    thinking: "#006BFF",
    complete: "#21D653",
    input: "#FF7A1A",
    error: "#FF2447",
  },
  dark: {
    empty: "#707B85",
    idle: "#F2F2EE",
    thinking: "#1683FF",
    complete: "#35D86B",
    input: "#FF9A3D",
    error: "#FF4B61",
  },
};

type SurfacePalette = {
  outer: string;
  keyTop: string;
  keyMiddle: string;
  keyBottom: string;
  border: string;
  innerBorder: string;
  frostTop: string;
  frostEnd: string;
  title: string;
  sheen: string;
  selected: string;
};

const SURFACES: Record<ThemeMode, SurfacePalette> = {
  light: {
    outer: "#C7CDD1",
    keyTop: "#FFFFFF",
    keyMiddle: "#F0F3F4",
    keyBottom: "#D6DBDE",
    border: "#FFFFFF",
    innerBorder: "#C4C9CD",
    frostTop: "#FFFFFF",
    frostEnd: "#AAB3BA",
    title: "#171C20",
    sheen: "#FFFFFF",
    selected: "#42E2C1",
  },
  dark: {
    outer: "#45484B",
    keyTop: "#343638",
    keyMiddle: "#2A2C2E",
    keyBottom: "#222426",
    border: "#55585B",
    innerBorder: "#3D4043",
    frostTop: "#FFFFFF",
    frostEnd: "#1C1E20",
    title: "#F2F2EF",
    sheen: "#FFFFFF",
    selected: "#4CE0C2",
  },
};

export function renderAgentKey(
  slot: number,
  title: string,
  status: AgentVisualStatus,
  selected = false,
  phase = 0,
  theme: ThemeMode = "light",
  hostBadge?: string,
  hostHealth: HostHealthState = "ready",
  contextUsedPercent?: number,
  showContextRing = true,
): string {
  return toDataUrl(
    renderAgentSvg(
      slot,
      title,
      status,
      selected,
      phase,
      theme,
      hostBadge,
      hostHealth,
      contextUsedPercent,
      showContextRing,
    ),
  );
}

export function renderAgentBlackKey(): string {
  return toDataUrl(renderAgentBlackSvg());
}

export function renderAgentBlackSvg(): string {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144"><rect width="144" height="144" fill="#000000"/></svg>';
}

export function renderAgentSvg(
  slot: number,
  title: string,
  status: AgentVisualStatus,
  selected = false,
  phase = 0,
  theme: ThemeMode = "light",
  hostBadge?: string,
  hostHealth: HostHealthState = "ready",
  contextUsedPercent?: number,
  showContextRing = true,
): string {
  const surface = SURFACES[theme];
  const color = SIGNAL_COLORS[theme][status];
  const [line1, line2, line3] = splitTitle(title);
  const statusPhase = status === "thinking" ? (phase + ((slot * 7) % 12)) % 12 : phase;
  const pulse = 0.7 + 0.3 * ((Math.sin((statusPhase / 12) * Math.PI * 2) + 1) / 2);
  const glowColor = status === "idle" ? (theme === "dark" ? "#D5D9DC" : "#AAB4BB") : color;
  const themeBoost = theme === "dark" ? 0.08 : 0;
  const glowOpacity = Math.min(
    1,
    (status === "empty"
      ? 0.12
      : status === "idle"
        ? 0.18
        : status === "thinking"
          ? 0.5 + pulse * 0.16
          : status === "input"
            ? 0.42 + pulse * 0.12
            : 0.52) + themeBoost,
  );
  const surfaceOpacity =
    (status === "empty"
      ? 0.04
      : status === "idle"
        ? 0.06
        : status === "thinking"
          ? 0.3 + pulse * 0.12
          : status === "input"
            ? 0.24 + pulse * 0.08
            : 0.28) + (theme === "dark" && status !== "empty" ? 0.06 : 0);
  const contextRingShown = hostHealth === "ready" && status !== "empty" && showContextRing;
  // The host badge yields the top-right corner to the context ring only while the ring is drawn.
  const badgeCenter = contextRingShown ? 96 : 116;
  const statusMark = hostHealth === "ready" ? renderAgentStatusMark(status, glowColor, statusPhase, pulse, theme) : "";
  let titleLayout: Array<{ value: string; y: number; maximum: number; minimum?: number; letterSpacing: string }>;
  if (line3) {
    titleLayout = [line1, line2, line3].map((value, index) => ({
      value,
      y: 62 + index * 29,
      maximum: 24,
      minimum: 17,
      letterSpacing: ".03",
    }));
  } else if (line2) {
    titleLayout = [
      { value: line1, y: 73, maximum: 26, minimum: 17, letterSpacing: ".04" },
      { value: line2, y: 107, maximum: 26, minimum: 17, letterSpacing: ".04" },
    ];
  } else {
    titleLayout = [{ value: line1, y: 90, maximum: 27, letterSpacing: ".04" }];
  }
  const titleMarkup = titleLayout
    .map(
      ({ value, y, maximum, minimum }) =>
        `<text x="72" y="${y}" font-size="${fitTitleFont(value, maximum, minimum)}" fill="${surface.title}">${escapeXml(value)}</text>`,
    )
    .join("");

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">` +
    `<defs>` +
    `<linearGradient id="keycap" x2="0" y2="1"><stop stop-color="${surface.keyTop}"/><stop offset=".48" stop-color="${surface.keyMiddle}"/><stop offset="1" stop-color="${surface.keyBottom}"/></linearGradient>` +
    `<linearGradient id="ft" y2="1"><stop stop-color="${surface.frostTop}" stop-opacity="${theme === "dark" ? ".12" : ".74"}"/><stop offset=".5" stop-color="${surface.frostTop}" stop-opacity="${theme === "dark" ? ".035" : ".12"}"/><stop offset="1" stop-color="${surface.frostEnd}" stop-opacity="${theme === "dark" ? ".28" : ".16"}"/></linearGradient>` +
    `<linearGradient id="w" x2="0" y2="1"><stop stop-color="${glowColor}" stop-opacity="0"/><stop offset=".48" stop-color="${glowColor}" stop-opacity="${svgNumber(surfaceOpacity * 0.28)}"/><stop offset="1" stop-color="${glowColor}" stop-opacity="${svgNumber(surfaceOpacity)}"/></linearGradient>` +
    `<radialGradient id="b" cy="100%" r="82%"><stop stop-color="${glowColor}" stop-opacity="${svgNumber(surfaceOpacity * 1.22)}"/><stop offset=".55" stop-color="${glowColor}" stop-opacity="${svgNumber(surfaceOpacity * 0.35)}"/><stop offset="1" stop-color="${glowColor}" stop-opacity="0"/></radialGradient>` +
    (selected
      ? `<radialGradient id="sb" cx="8%" cy="8%" r="90%"><stop stop-color="${surface.selected}" stop-opacity="${theme === "dark" ? ".32" : ".25"}"/><stop offset=".54" stop-color="${surface.selected}" stop-opacity=".06"/><stop offset="1" stop-color="${surface.selected}" stop-opacity="0"/></radialGradient>`
      : ``) +
    `<filter id="g" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="4.2"/></filter>` +
    `</defs>` +
    `<rect data-theme="${theme}" x="4.5" y="4.5" width="135" height="135" rx="20" fill="${surface.outer}" fill-opacity=".96"/>` +
    `<rect data-agent-status-band="${status}" x="7" y="7" width="130" height="130" rx="17" fill="none" stroke="${glowColor}" stroke-width="8" stroke-opacity="${svgNumber(glowOpacity)}" filter="url(#g)"/>` +
    (selected
      ? `<rect x="7" y="7" width="130" height="130" rx="17" fill="none" stroke="${surface.selected}" stroke-width="7" stroke-opacity=".34" filter="url(#g)"/>`
      : ``) +
    `<rect x="9" y="9" width="126" height="126" rx="14" fill="url(#keycap)" stroke="${surface.border}" stroke-width="1.5" stroke-opacity="${theme === "dark" ? ".92" : ".88"}"/>` +
    `<rect x="9" y="9" width="126" height="126" rx="14" fill="url(#w)"/>` +
    `<rect x="9" y="9" width="126" height="126" rx="14" fill="url(#b)"/>` +
    (selected ? `<rect x="9" y="9" width="126" height="126" rx="14" fill="url(#sb)"/>` : ``) +
    `<rect x="12" y="12" width="120" height="120" rx="12" fill="url(#ft)" stroke="${surface.innerBorder}" opacity="${theme === "dark" ? ".86" : ".72"}"/>` +
    (theme === "dark"
      ? ``
      : `<path d="M18 21C46 12 99 12 126 23" fill="none" stroke="${surface.sheen}" stroke-width="6" stroke-linecap="round" opacity=".68"/>`) +
    renderHostHealthMark(hostHealth, theme) +
    (contextRingShown ? renderContextRing(contextUsedPercent, theme, surface) : ``) +
    (hostBadge
      ? `<g data-agent-host="${escapeXml(hostBadge)}"><rect x="${badgeCenter - 10}" y="16" width="20" height="18" rx="7" fill="${surface.title}" fill-opacity=".11"/><text x="${badgeCenter}" y="29" text-anchor="middle" font-family="Bahnschrift, Segoe UI, Arial, sans-serif" font-size="11" font-weight="700" fill="${surface.title}" fill-opacity=".82">${escapeXml(hostBadge)}</text></g>`
      : ``) +
    `<g font-family="Bahnschrift, Segoe UI Variable Display, Segoe UI, Arial, sans-serif" text-anchor="middle" font-weight="650" letter-spacing="${titleLayout[0]!.letterSpacing}">${titleMarkup}</g>` +
    statusMark +
    `</svg>`
  );
}

// The consumer percent-decodes the payload, so only code points that would change how the
// URI is split or decoded need escaping: `%` (decode marker), `#`/`?` (fragment and query
// delimiters), C0 controls and everything above ASCII. Markup characters stay literal, which
// keeps the key image roughly a third smaller than encodeURIComponent output.
const DATA_URL_PREFIX = "data:image/svg+xml;charset=utf8,";
const DATA_URL_ESCAPES = /[%#?]|[^\x20-\x7E]/gu;

// Exact compact number text: drop leading zeros and redundant trailing zeros so the same
// value costs fewer payload bytes ("0.520" -> ".52", "180.00" -> "180").
function svgNumber(value: number, decimals = 3): string {
  const fixed = value.toFixed(decimals);
  return fixed.includes(".")
    ? fixed
        .replace(/0+$/, "")
        .replace(/\.$/, "")
        .replace(/^(-?)0\./, "$1.")
    : fixed;
}

export function toDataUrl(svg: string): string {
  return `${DATA_URL_PREFIX}${normalizeXmlText(svg).replace(DATA_URL_ESCAPES, (character) => encodeURIComponent(character))}`;
}

const PAINT_PROPERTIES = new Set(["fill", "stroke", "color", "stop-color", "flood-color", "lighting-color"]);
const MONOCHROME_PAINT = /^(?:currentColor|black|white|#(?:000000|000|ffffff|fff))$/i;

function findMarkupTagEnd(markup: string, start: number): number {
  let quote = "";
  for (let index = start; index < markup.length; index++) {
    const character = markup[index]!;
    if (quote) {
      if (character === quote) quote = "";
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      return index;
    }
  }
  return -1;
}

function recolorPaint(value: string, glyphColor: string): string {
  return MONOCHROME_PAINT.test(value.trim()) ? glyphColor : value;
}

function recolorStyle(style: string, glyphColor: string): string {
  return style
    .split(";")
    .map((declaration) => {
      const colon = declaration.indexOf(":");
      if (colon < 0) return declaration;
      if (!PAINT_PROPERTIES.has(declaration.slice(0, colon).trim().toLowerCase())) return declaration;
      const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(declaration.slice(colon + 1))!;
      const value = match[2]!;
      const important = /^([\s\S]*?)(\s*!important)$/i.exec(value);
      const recolored = important
        ? `${recolorPaint(important[1]!, glyphColor)}${important[2]}`
        : recolorPaint(value, glyphColor);
      return `${declaration.slice(0, colon + 1)}${match[1]!}${recolored}${match[3]!}`;
    })
    .join(";");
}

function recolorAttributeValue(name: string, value: string, glyphColor: string): string {
  const lowerName = name.toLowerCase();
  if (lowerName === "style") return recolorStyle(value, glyphColor);
  return PAINT_PROPERTIES.has(lowerName) ? recolorPaint(value, glyphColor) : value;
}

function recolorTagAttributes(tag: string, glyphColor: string): string {
  let index = 1;
  while (index < tag.length && !/[\s/>]/.test(tag[index]!)) index++;
  let output = tag.slice(0, index);
  while (index < tag.length) {
    const character = tag[index]!;
    if (character === ">" || character === "/") return output + tag.slice(index);
    if (/\s/.test(character)) {
      output += character;
      index++;
      continue;
    }
    const nameStart = index;
    while (index < tag.length && !/[\s=/>]/.test(tag[index]!)) index++;
    const name = tag.slice(nameStart, index);
    output += name;
    const spaceStart = index;
    while (index < tag.length && /\s/.test(tag[index]!)) index++;
    output += tag.slice(spaceStart, index);
    if (tag[index] !== "=") continue;
    output += "=";
    index++;
    const valueSpaceStart = index;
    while (index < tag.length && /\s/.test(tag[index]!)) index++;
    output += tag.slice(valueSpaceStart, index);
    const quote = tag[index];
    if (quote !== '"' && quote !== "'") {
      const valueStart = index;
      while (index < tag.length && !/[\s/>]/.test(tag[index]!)) index++;
      output += recolorAttributeValue(name, tag.slice(valueStart, index), glyphColor);
      continue;
    }
    index++;
    const valueStart = index;
    while (index < tag.length && tag[index] !== quote) index++;
    output += `${quote}${recolorAttributeValue(name, tag.slice(valueStart, index), glyphColor)}`;
    if (tag[index] === quote) {
      output += quote;
      index++;
    }
  }
  return output;
}

function rawMarkupTerminator(markup: string, start: number): { terminator: string; openingLength: number } | undefined {
  for (const [opening, terminator] of [
    ["<!--", "-->"],
    ["<![CDATA[", "]]>"],
    ["<?", "?>"],
  ] as const) {
    if (markup.startsWith(opening, start)) return { terminator, openingLength: opening.length };
  }
  return undefined;
}

function recolorStyleBlock(css: string, glyphColor: string): string {
  return css.replace(/\{([^{}]*)\}/g, (_match, declarations: string) => `{${recolorStyle(declarations, glyphColor)}}`);
}

function recolorPaintMarkup(markup: string, glyphColor: string): string {
  let output = "";
  let index = 0;
  while (index < markup.length) {
    const tagStart = markup.indexOf("<", index);
    if (tagStart < 0) return output + markup.slice(index);
    output += markup.slice(index, tagStart);
    const raw = rawMarkupTerminator(markup, tagStart);
    if (raw) {
      const end = markup.indexOf(raw.terminator, tagStart + raw.openingLength);
      if (end < 0) return output + markup.slice(tagStart);
      output += markup.slice(tagStart, end + raw.terminator.length);
      index = end + raw.terminator.length;
      continue;
    }
    const tagEnd = findMarkupTagEnd(markup, tagStart + 1);
    if (tagEnd < 0) return output + markup.slice(tagStart);
    const tag = markup.slice(tagStart, tagEnd + 1);
    output += tag.startsWith("<!") ? tag : recolorTagAttributes(tag, glyphColor);
    index = tagEnd + 1;
    if (/^<style(?:\s|>)/i.test(tag) && !/\/>\s*$/.test(tag)) {
      const closeMatch = /<\/style\s*>/i.exec(markup.slice(index));
      if (!closeMatch) return output + recolorStyleBlock(markup.slice(index), glyphColor);
      output += recolorStyleBlock(markup.slice(index, index + closeMatch.index), glyphColor);
      output += closeMatch[0];
      index += closeMatch.index + closeMatch[0].length;
    }
  }
  return output;
}

export function renderImportedKeycap(svg: string, theme: ThemeMode = "light"): string {
  const rootOpen = /<svg\b/i.exec(svg);
  const rootTagEnd = rootOpen ? findMarkupTagEnd(svg, rootOpen.index + rootOpen[0].length) : -1;
  if (!rootOpen || rootTagEnd < 0) throw new Error("The imported SVG has no usable viewBox.");
  const rootAttributes = svg.slice(rootOpen.index + rootOpen[0].length, rootTagEnd);
  const viewBox = rootAttributes.match(/\bviewBox\s*=\s*["']([^"']+)["']/i)?.[1];
  const bodyStart = rootTagEnd + 1;
  const closeMatch = /<\/svg\s*>/i.exec(svg.slice(bodyStart));
  const body = closeMatch ? svg.slice(bodyStart, bodyStart + closeMatch.index) : "";
  if (!viewBox || !body || !/^[\d.\s-]+$/.test(viewBox)) throw new Error("The imported SVG has no usable viewBox.");
  if (/<svg\b/i.test(body)) throw new Error("The imported SVG contains nested SVG content.");
  const values = viewBox.trim().split(/\s+/).map(Number);
  if (values.length !== 4) throw new Error("The imported SVG viewBox is invalid.");
  const [minX = 0, minY = 0, width = 0, height = 0] = values;
  if (![minX, minY, width, height].every(Number.isFinite) || width <= 0 || height <= 0)
    throw new Error("The imported SVG dimensions are invalid.");

  const surface = SURFACES[theme];
  const glyphColor = theme === "dark" ? "#F2F2EE" : "#24292D";
  const size = 108;
  const scale = Math.min(size / width, size / height);
  const x = 18 + (size - width * scale) / 2 - minX * scale;
  const y = 18 + (size - height * scale) / 2 - minY * scale;
  const glyph = recolorPaintMarkup(body, glyphColor);
  const rootFill = rootAttributes.match(/\bfill\s*=\s*["']([^"']*)["']/i)?.[1];
  const inheritedFill = rootFill && MONOCHROME_PAINT.test(rootFill.trim()) ? glyphColor : "none";

  return toDataUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
    <defs><linearGradient id="keycap" x2="0" y2="1"><stop stop-color="${surface.keyTop}"/><stop offset=".52" stop-color="${surface.keyMiddle}"/><stop offset="1" stop-color="${surface.keyBottom}"/></linearGradient></defs>
    <rect data-theme="${theme}" x="4" y="4" width="136" height="136" rx="18" fill="url(#keycap)" stroke="${surface.border}" stroke-width="2" stroke-opacity="${theme === "dark" ? ".88" : ".34"}"/>
    <rect x="7.5" y="7.5" width="129" height="129" rx="15" fill="none" stroke="${surface.innerBorder}"/>
    <path d="M16 18C45 8 101 8 128 20" fill="none" stroke="${surface.sheen}" stroke-width="6" stroke-linecap="round" opacity="${theme === "dark" ? "0" : ".72"}"/>
    <g data-icon-source="local-user-file" transform="translate(${x.toFixed(3)} ${y.toFixed(3)}) scale(${scale.toFixed(5)})" fill="${inheritedFill}" color="${glyphColor}">${glyph}</g>
  </svg>`);
}

export function renderBuiltinKeycap(name: BuiltinIconName, theme: ThemeMode = "light"): string {
  const surface = SURFACES[theme];
  const glyphColor = theme === "dark" ? "#F2F2EE" : "#24292D";
  const glyphs: Record<BuiltinIconName, string> = {
    back: `<path d="M88 36L58 62l30 26M59 62h41"/>`,
    forward: `<path d="M56 36l30 26-30 26M44 62h41"/>`,
    sidebar: `<rect x="39" y="34" width="66" height="56" rx="10"/><path d="M64 34v56M48 48h8M48 61h8M48 74h8"/>`,
    home: `<path d="M40 60l32-27 32 27M50 56v35h44V56M65 91V70h14v21"/>`,
    navigation: `<circle cx="58" cy="48" r="6"/><circle cx="86" cy="48" r="6"/><circle cx="58" cy="76" r="6"/><circle cx="86" cy="76" r="6"/>`,
  };
  return toDataUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
    <defs><linearGradient id="keycap" x2="0" y2="1"><stop stop-color="${surface.keyTop}"/><stop offset=".52" stop-color="${surface.keyMiddle}"/><stop offset="1" stop-color="${surface.keyBottom}"/></linearGradient></defs>
    <rect data-theme="${theme}" x="4" y="4" width="136" height="136" rx="18" fill="url(#keycap)" stroke="${surface.border}" stroke-width="2" stroke-opacity="${theme === "dark" ? ".88" : ".34"}"/>
    <rect x="7.5" y="7.5" width="129" height="129" rx="15" fill="none" stroke="${surface.innerBorder}"/>
    <path d="M16 18C45 8 101 8 128 20" fill="none" stroke="${surface.sheen}" stroke-width="6" stroke-linecap="round" opacity="${theme === "dark" ? "0" : ".72"}"/>
    <g data-icon-source="codex-deck-original" fill="none" stroke="${glyphColor}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" transform="translate(0 10)">${glyphs[name]}</g>
  </svg>`);
}

export function renderFallbackKeycap(keycapId: string, theme: ThemeMode = "light"): string {
  const surface = SURFACES[theme];
  const label = escapeXml(keycapId);
  const fontSize = keycapId.length <= 4 ? 34 : keycapId.length === 5 ? 29 : 24;
  return toDataUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
    <defs><linearGradient id="keycap" x2="0" y2="1"><stop stop-color="${surface.keyTop}"/><stop offset=".52" stop-color="${surface.keyMiddle}"/><stop offset="1" stop-color="${surface.keyBottom}"/></linearGradient></defs>
    <rect data-theme="${theme}" x="4" y="4" width="136" height="136" rx="18" fill="url(#keycap)" stroke="${surface.border}" stroke-width="2" stroke-opacity="${theme === "dark" ? ".88" : ".34"}"/>
    <rect x="7.5" y="7.5" width="129" height="129" rx="15" fill="none" stroke="${surface.innerBorder}"/>
    <text data-icon-source="fallback-label" x="72" y="83" text-anchor="middle" font-family="Bahnschrift, Segoe UI Variable Display, Segoe UI, Arial, sans-serif" font-size="${fontSize}" font-weight="700" letter-spacing=".7" fill="${surface.title}">${label}</text>
  </svg>`);
}

export function renderHostTargetKey(label: "WIN" | "MAC", health: HostHealthState, theme: ThemeMode = "dark"): string {
  const surface = SURFACES[theme];
  const signal =
    health === "ready"
      ? "#35D86B"
      : health === "degraded"
        ? SIGNAL_COLORS[theme].input
        : health === "offline"
          ? SIGNAL_COLORS[theme].error
          : SIGNAL_COLORS[theme].empty;
  const status =
    health === "ready" ? "READY" : health === "degraded" ? "DEGRADED" : health === "offline" ? "OFFLINE" : "CONNECT";
  const glow = health === "degraded" || health === "offline";
  return toDataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144" text-anchor="middle" font-family="Bahnschrift, Segoe UI Variable Display, Segoe UI, Arial, sans-serif" font-weight="700">` +
      `<defs>` +
      `<linearGradient id="keycap" x2="0" y2="1"><stop stop-color="${surface.keyTop}"/><stop offset=".52" stop-color="${surface.keyMiddle}"/><stop offset="1" stop-color="${surface.keyBottom}"/></linearGradient>` +
      `<radialGradient id="hb" cy="100%" r="78%"><stop stop-color="${signal}" stop-opacity=".36"/><stop offset="1" stop-color="${signal}" stop-opacity="0"/></radialGradient>` +
      (glow
        ? `<filter id="hg" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="4"/></filter>`
        : ``) +
      `</defs>` +
      `<rect data-theme="${theme}" x="4" y="4" width="136" height="136" rx="18" fill="url(#keycap)" stroke="${surface.border}" stroke-width="2" stroke-opacity="${theme === "dark" ? ".88" : ".34"}"/>` +
      `<rect data-host-health="${health}" x="7.5" y="7.5" width="129" height="129" rx="15" fill="url(#hb)" stroke="${signal}" stroke-width="2" stroke-opacity="${health === "ready" ? ".34" : ".82"}"/>` +
      (glow
        ? `<rect x="8" y="8" width="128" height="128" rx="15" fill="none" stroke="${signal}" stroke-width="7" stroke-opacity=".24" filter="url(#hg)"/>`
        : ``) +
      `<text x="72" y="69" font-size="27" letter-spacing="1.4" fill="${surface.title}">${label}</text>` +
      `<circle cx="72" cy="91" r="5" fill="${signal}"/><circle cx="72" cy="91" r="11" fill="${signal}" fill-opacity=".10"/>` +
      `<text x="72" y="116" font-size="${health === "degraded" ? 11 : 12}" letter-spacing="1" fill="${signal}">${status}</text>` +
      `</svg>`,
  );
}

export function renderUsageLimitKey(
  window: UsageWindow | undefined,
  requestedKind: UsageWindowKind,
  theme: ThemeMode = "dark",
  health: HostHealthState = "ready",
  source?: UsageSource,
  showRemaining = false,
): string {
  const surface = SURFACES[theme];
  const remaining = window ? Math.round(clampPercent(window.remainingPercent)) : null;
  const used = window ? Math.round(clampPercent(window.usedPercent)) : null;
  const shown = showRemaining ? remaining : used;
  const valueName = showRemaining ? "remaining" : "used";
  const signal = usageSignal(remaining, health, theme);
  const track = theme === "dark" ? "#45494C" : "#AAB2B8";
  const circumference = 2 * Math.PI * 40;
  const dash = shown == null ? 0 : (circumference * shown) / 100;
  const label = usageLabel(window?.kind ?? requestedKind);
  const digits = shown == null ? 0 : String(shown).length;
  const numberX = digits >= 3 ? 61 : digits === 2 ? 65 : 69;
  const fontSize = digits >= 3 ? 27 : 30;
  const mark = providerMarkForSource(source);
  const markMarkup = mark ? renderProviderMark(mark, 13, 11, 22) : "";
  const glow = health === "degraded" || health === "offline";
  return toDataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144" font-family="Bahnschrift, Segoe UI, Arial, sans-serif" font-weight="700">` +
      `<defs>` +
      `<linearGradient id="keycap" x2="0" y2="1"><stop stop-color="${surface.keyTop}"/><stop offset=".52" stop-color="${surface.keyMiddle}"/><stop offset="1" stop-color="${surface.keyBottom}"/></linearGradient>` +
      `<radialGradient id="ub" cy="52%" r="52%"><stop stop-color="${signal}" stop-opacity=".13"/><stop offset=".76" stop-color="${signal}" stop-opacity=".02"/><stop offset="1" stop-color="${signal}" stop-opacity="0"/></radialGradient>` +
      (glow
        ? `<filter id="ug" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="4"/></filter>`
        : ``) +
      `</defs>` +
      `<rect data-theme="${theme}" x="4" y="4" width="136" height="136" rx="18" fill="url(#keycap)" stroke="${surface.border}" stroke-width="2" stroke-opacity="${theme === "dark" ? ".88" : ".34"}"/>` +
      `<rect x="7.5" y="7.5" width="129" height="129" rx="15" fill="none" stroke="${surface.innerBorder}"/>` +
      `<circle cx="72" cy="70" r="55" fill="url(#ub)"/>` +
      `<circle cx="72" cy="70" r="40" fill="none" stroke="${track}" stroke-width="7"/>` +
      (shown == null
        ? ``
        : `<circle data-usage-${valueName}="${shown}" cx="72" cy="70" r="40" fill="none" stroke="${signal}" stroke-width="7" stroke-linecap="round" stroke-dasharray="${svgNumber(dash, 2)} ${svgNumber(circumference, 2)}" transform="rotate(-90 72 70)"/>`) +
      (glow
        ? `<circle cx="72" cy="70" r="48" fill="none" stroke="${signal}" stroke-width="4" stroke-opacity=".13" filter="url(#ug)"/>`
        : ``) +
      (shown == null
        ? `<text x="72" y="80" text-anchor="middle" font-size="31" fill="${signal}">—</text>`
        : `<text data-usage-value="${shown}" x="${numberX}" y="80" text-anchor="middle" fill="${surface.title}" font-size="${fontSize}">${shown}</text><g data-usage-percent="vector" transform="translate(87 57)" fill="none" stroke="${signal}" stroke-width="2.4" stroke-linecap="round"><circle cx="2.5" cy="2.5" r="1.7"/><circle cx="10" cy="12" r="1.7"/><path d="M11 1L1.5 13.5"/></g>`) +
      `<text x="72" y="126" text-anchor="middle" fill="${surface.title}" fill-opacity=".62" font-size="11" letter-spacing="1.2">${label}</text>` +
      markMarkup +
      `</svg>`,
  );
}

export function renderUsageOverviewKey(
  top: UsageWindow | undefined,
  topLabel: string,
  bottom: UsageWindow | undefined,
  bottomLabel: string,
  theme: ThemeMode = "dark",
  health: HostHealthState = "ready",
  source?: UsageSource,
  showRemaining = false,
  layout: UsageOverviewLayout = "bars",
): string {
  const surface = SURFACES[theme];
  const mark = providerMarkForSource(source);
  const markMarkup = mark ? renderProviderMark(mark, 23, 11, 16) : "";
  const windows =
    layout === "rings"
      ? `${renderUsageRing(topLabel, top, 40, surface, theme, health, showRemaining)}
    ${renderUsageRing(bottomLabel, bottom, 104, surface, theme, health, showRemaining)}`
      : layout === "split"
        ? `${renderUsageSplitRing(topLabel, top, "top", surface, theme, health, showRemaining)}
    ${renderUsageSplitRing(bottomLabel, bottom, "bottom", surface, theme, health, showRemaining)}
    ${renderUsageSplitDivider(surface)}`
        : `${renderUsageBar(topLabel, top, 44, surface, theme, health, showRemaining)}
    ${renderUsageBar(bottomLabel, bottom, 93, surface, theme, health, showRemaining)}`;
  return toDataUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
    <defs><linearGradient id="keycap" x2="0" y2="1"><stop stop-color="${surface.keyTop}"/><stop offset=".52" stop-color="${surface.keyMiddle}"/><stop offset="1" stop-color="${surface.keyBottom}"/></linearGradient></defs>
    <rect data-theme="${theme}" x="4" y="4" width="136" height="136" rx="18" fill="url(#keycap)" stroke="${surface.border}" stroke-width="2" stroke-opacity="${theme === "dark" ? ".88" : ".34"}"/>
    <rect x="7.5" y="7.5" width="129" height="129" rx="15" fill="none" stroke="${surface.innerBorder}"/>
    ${markMarkup}
    ${windows}
  </svg>`);
}

export function renderRateLimitResetKey(
  available: number | null,
  theme: ThemeMode = "dark",
  health: HostHealthState = "ready",
): string {
  const surface = SURFACES[theme];
  const count = available == null ? null : Math.max(0, Math.floor(available));
  const enabled = count != null && count > 0 && health === "ready";
  const glyph = enabled ? (theme === "dark" ? "#F2F2EE" : "#24292D") : SIGNAL_COLORS[theme].empty;
  const countColor = enabled ? SIGNAL_COLORS[theme].thinking : SIGNAL_COLORS[theme].empty;
  const healthColor = usageSignal(null, health, theme);
  return toDataUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
    <defs>
      <linearGradient id="keycap" x2="0" y2="1"><stop stop-color="${surface.keyTop}"/><stop offset=".52" stop-color="${surface.keyMiddle}"/><stop offset="1" stop-color="${surface.keyBottom}"/></linearGradient>
      <radialGradient id="resetBloom" cx="50%" cy="50%" r="50%"><stop stop-color="${countColor}" stop-opacity="${enabled ? ".13" : "0"}"/><stop offset="1" stop-color="${countColor}" stop-opacity="0"/></radialGradient>
    </defs>
    <rect data-theme="${theme}" x="4" y="4" width="136" height="136" rx="18" fill="url(#keycap)" stroke="${surface.border}" stroke-width="2" stroke-opacity="${theme === "dark" ? ".88" : ".34"}"/>
    <rect x="7.5" y="7.5" width="129" height="129" rx="15" fill="none" stroke="${surface.innerBorder}"/>
    <circle cx="72" cy="69" r="54" fill="url(#resetBloom)"/>
    <g transform="translate(33.6 30.6) scale(3.2)" fill="none" stroke="${glyph}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>
    </g>
    <text data-reset-credits="${count ?? "unknown"}" x="72" y="78" text-anchor="middle" fill="${countColor}" font-family="Bahnschrift, Segoe UI, Arial, sans-serif" font-size="23" font-weight="700">${count == null ? "—" : count > 99 ? "99+" : count}</text>
    ${health !== "ready" ? `<circle cx="122" cy="22" r="5" fill="${healthColor}"/>` : ""}
  </svg>`);
}

function renderUsageBar(
  label: string,
  window: UsageWindow | undefined,
  y: number,
  surface: SurfacePalette,
  theme: ThemeMode,
  health: HostHealthState,
  showRemaining = false,
): string {
  const remaining = window ? Math.round(clampPercent(window.remainingPercent)) : null;
  const used = window ? Math.round(clampPercent(window.usedPercent)) : null;
  const shown = showRemaining ? remaining : used;
  const valueName = showRemaining ? "remaining" : "used";
  const signal = usageSignal(remaining, health, theme);
  const track = theme === "dark" ? "#45494C" : "#AAB2B8";
  const width = shown == null ? 0 : (96 * shown) / 100;
  return `<g data-usage-window="${label}">
    <text x="24" y="${y}" fill="${surface.title}" fill-opacity=".72" font-family="Bahnschrift, Segoe UI, Arial, sans-serif" font-size="12" font-weight="700" letter-spacing=".8">${label}</text>
    <text x="120" y="${y}" text-anchor="end" fill="${shown == null ? signal : surface.title}" font-family="Bahnschrift, Segoe UI, Arial, sans-serif" font-size="14" font-weight="700">${shown == null ? "—" : `${shown}%`}</text>
    <rect x="24" y="${y + 10}" width="96" height="10" rx="5" fill="${track}"/>
    ${shown == null ? "" : `<rect data-usage-${valueName}="${shown}" x="24" y="${y + 10}" width="${width.toFixed(2)}" height="10" rx="5" fill="${signal}"/>`}
  </g>`;
}

function renderUsageRing(
  label: string,
  window: UsageWindow | undefined,
  cx: number,
  surface: SurfacePalette,
  theme: ThemeMode,
  health: HostHealthState,
  showRemaining: boolean,
): string {
  const remaining = window ? Math.round(clampPercent(window.remainingPercent)) : null;
  const used = window ? Math.round(clampPercent(window.usedPercent)) : null;
  const shown = showRemaining ? remaining : used;
  const valueName = showRemaining ? "remaining" : "used";
  const signal = usageSignal(remaining, health, theme);
  const track = theme === "dark" ? "#45494C" : "#AAB2B8";
  const radius = 24;
  const circumference = 2 * Math.PI * radius;
  const dash = shown == null ? 0 : (circumference * shown) / 100;
  return `<g data-usage-window="${label}">
    <circle cx="${cx}" cy="70" r="${radius}" fill="none" stroke="${track}" stroke-width="6"/>
    ${shown == null ? "" : `<circle data-usage-${valueName}="${shown}" cx="${cx}" cy="70" r="${radius}" fill="none" stroke="${signal}" stroke-width="6" stroke-linecap="round" stroke-dasharray="${dash.toFixed(2)} ${circumference.toFixed(2)}" transform="rotate(-90 ${cx} 70)"/>`}
    <text x="${cx}" y="78" text-anchor="middle" font-family="Bahnschrift, Segoe UI, Arial, sans-serif" font-weight="700" font-size="21" fill="${shown == null ? signal : surface.title}">${shown ?? "—"}</text>
    <text x="${cx}" y="116" text-anchor="middle" font-family="Bahnschrift, Segoe UI, Arial, sans-serif" font-weight="700" font-size="12" letter-spacing="1.2" fill="${surface.title}" fill-opacity=".62">${escapeXml(label)}</text>
  </g>`;
}

function renderUsageSplitRing(
  label: string,
  window: UsageWindow | undefined,
  side: "top" | "bottom",
  surface: SurfacePalette,
  theme: ThemeMode,
  health: HostHealthState,
  showRemaining: boolean,
): string {
  const remaining = window ? Math.round(clampPercent(window.remainingPercent)) : null;
  const used = window ? Math.round(clampPercent(window.usedPercent)) : null;
  const shown = showRemaining ? remaining : used;
  const valueName = showRemaining ? "remaining" : "used";
  const signal = usageSignal(remaining, health, theme);
  const track = theme === "dark" ? "#45494C" : "#AAB2B8";
  const cx = 72;
  const cy = 70;
  const radius = 42;
  const strokeWidth = 7;
  const [start, end] = side === "top" ? [276, 444] : [96, 264];
  const base = usageArc(cx, cy, radius, start, end, 1);
  const filled = shown == null ? "" : usageArc(cx, cy, radius, start, start + (end - start) * (shown / 100), 1);
  const y = side === "top" ? 63 : 93;
  return `<g data-usage-window="${label}">
    <path d="${base}" fill="none" stroke="${track}" stroke-width="${strokeWidth}" stroke-linecap="round"/>
    ${shown == null ? "" : `<path data-usage-${valueName}="${shown}" d="${filled}" fill="none" stroke="${signal}" stroke-width="${strokeWidth}" stroke-linecap="round"/>`}
    <text x="${cx}" y="${y}" text-anchor="middle" font-family="Bahnschrift, Segoe UI, Arial, sans-serif" font-weight="700" fill="${surface.title}"><tspan font-size="11" fill-opacity=".62" letter-spacing="1">${escapeXml(label)}</tspan><tspan font-size="21" dx="5">${shown ?? "—"}</tspan></text>
  </g>`;
}

function renderUsageSplitDivider(surface: SurfacePalette): string {
  return `<line x1="50" y1="71" x2="94" y2="71" stroke="${surface.title}" stroke-opacity=".14" stroke-width="2"/>`;
}

function usageArc(cx: number, cy: number, radius: number, from: number, to: number, sweep: 0 | 1): string {
  const [x1, y1] = usageArcPoint(cx, cy, radius, from);
  const [x2, y2] = usageArcPoint(cx, cy, radius, to);
  return `M${x1} ${y1}A${radius} ${radius} 0 0 ${sweep} ${x2} ${y2}`;
}

function usageArcPoint(cx: number, cy: number, radius: number, degrees: number): [string, string] {
  const angle = ((degrees - 90) * Math.PI) / 180;
  return [(cx + radius * Math.cos(angle)).toFixed(2), (cy + radius * Math.sin(angle)).toFixed(2)];
}

function usageSignal(remaining: number | null, health: HostHealthState, theme: ThemeMode): string {
  if (health === "offline") return SIGNAL_COLORS[theme].error;
  if (health === "degraded" || health === "connecting") return SIGNAL_COLORS[theme].input;
  if (remaining == null) return SIGNAL_COLORS[theme].empty;
  return remaining <= 20 ? SIGNAL_COLORS[theme].error : SIGNAL_COLORS[theme].complete;
}

// XML 1.0 permits tab, line feed, carriage return, and printable scalar values. Replace
// malformed UTF-16 with U+FFFD and other XML-invalid characters with a space so SVG text
// stays parseable and URI encoding never receives lone surrogates.
function normalizeXmlText(value: string): string {
  let result = "";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) result += "\uFFFD";
    else if (
      code === 0x9 ||
      code === 0xa ||
      code === 0xd ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff)
    )
      result += character;
    else result += " ";
  }
  return result;
}

export function escapeXml(value: string): string {
  return normalizeXmlText(value).replace(
    /[&<>'"]/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "'": "&apos;",
        '"': "&quot;",
      })[character] ?? character,
  );
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemes(value: string): string[] {
  return Array.from(GRAPHEME_SEGMENTER.segment(value), ({ segment }) => segment);
}

function splitTitle(value: string): [string, string, string] {
  const clean = normalizeXmlText(value).replace(/\s+/g, " ").trim();
  const characters = graphemes(clean);
  if (characters.length <= 10) return [clean, "", ""];

  const lines: string[] = [];
  let remaining = characters;
  while (remaining.length && lines.length < 3) {
    if (remaining.length <= 10) {
      lines.push(remaining.join(""));
      remaining = [];
      break;
    }
    const lastSpace = remaining.slice(0, 11).lastIndexOf(" ");
    const nextSpace = remaining.indexOf(" ");
    const breakAt = lastSpace > 0 ? lastSpace : nextSpace > 0 && nextSpace <= 12 ? nextSpace : 10;
    lines.push(remaining.slice(0, breakAt).join("").trim());
    remaining = remaining.slice(breakAt);
    while (remaining[0] === " ") remaining.shift();
  }
  if (remaining.length && lines.length === 3) lines[2] = `${graphemes(lines[2]!).slice(0, 9).join("")}…`;
  return [lines[0] ?? "", lines[1] ?? "", lines[2] ?? ""];
}

function fitTitleFont(value: string, maximum: number, minimum = 15.5): string {
  let units = 0;
  for (const character of value) {
    if (/\s/.test(character)) units += 0.32;
    else if (/[ilI1.,:;'|!]/.test(character)) units += 0.3;
    else if (/[MW@%&]/.test(character)) units += 0.88;
    else if (/[A-ZÄÖÜ]/.test(character)) units += 0.63;
    else units += 0.54;
  }
  return Math.max(minimum, Math.min(maximum, 108 / Math.max(units, 1))).toFixed(2);
}

function renderAgentStatusMark(
  status: AgentVisualStatus,
  color: string,
  phase: number,
  pulse: number,
  theme: ThemeMode,
): string {
  const contrastInk = theme === "dark" ? "#FFFFFF" : "#15202A";
  if (status === "thinking") {
    const x = 15 + (phase % 12) * 1.2;
    return `<g data-agent-motion="working"><rect x="13" y="19" width="26" height="11" rx="5.5" fill="${contrastInk}" fill-opacity=".16" stroke="${contrastInk}" stroke-width="1.5" stroke-opacity=".42"/><rect x="${x.toFixed(2)}" y="21" width="10" height="7" rx="3.5" fill="${contrastInk}" fill-opacity=".98" stroke="${color}" stroke-width="1"/><rect x="${(x - 2).toFixed(2)}" y="19" width="14" height="11" rx="5.5" fill="${color}" fill-opacity=".38" filter="url(#g)"/></g>`;
  }
  if (status === "input")
    return `<g data-agent-motion="input" fill="${color}" fill-opacity="${svgNumber(0.72 + pulse * 0.24)}"><rect x="19" y="17" width="4" height="17" rx="2"/><rect x="27" y="17" width="4" height="17" rx="2"/><circle cx="25" cy="25" r="14" fill="${color}" fill-opacity="${svgNumber(0.04 + pulse * 0.06)}" filter="url(#g)"/></g>`;
  if (status === "complete")
    return `<g data-agent-motion="complete" fill="none" stroke="${color}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"><circle cx="25" cy="25" r="11"/><path d="M19 25l4 4 8-9"/></g>`;
  if (status === "error")
    return `<g data-agent-motion="error" fill="none" stroke="${color}" stroke-width="4" stroke-linecap="round"><circle cx="25" cy="25" r="11"/><path d="M20 20l10 10M30 20L20 30"/></g>`;
  if (status === "empty")
    return `<rect data-agent-motion="empty" x="18" y="23" width="14" height="4" rx="2" fill="${color}" fill-opacity=".32"/>`;
  return `<circle data-agent-motion="idle" cx="25" cy="25" r="6" fill="${contrastInk}" fill-opacity=".98" stroke="${color}" stroke-width="2"/><circle cx="25" cy="25" r="11" fill="none" stroke="${contrastInk}" stroke-width="2" stroke-opacity=".42"/>`;
}

function renderHostHealthMark(health: HostHealthState, theme: ThemeMode): string {
  if (health === "ready") return "";
  if (health === "degraded") {
    const color = SIGNAL_COLORS[theme].input;
    return `<g data-agent-host-health="degraded"><path d="M25 15l11 20H14z" fill="${color}"/><text x="25" y="31" text-anchor="middle" font-family="Arial, sans-serif" font-size="14" font-weight="900" fill="#17191B">!</text></g>`;
  }
  if (health === "offline") {
    const color = SIGNAL_COLORS[theme].error;
    return `<g data-agent-host-health="offline" fill="${color}"><circle cx="25" cy="25" r="11"/><path d="M20 20l10 10m0-10L20 30" fill="none" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round"/></g>`;
  }
  return `<g data-agent-host-health="connecting" fill="${SIGNAL_COLORS[theme].empty}"><circle cx="18" cy="25" r="2.5"/><circle cx="25" cy="25" r="2.5"/><circle cx="32" cy="25" r="2.5"/></g>`;
}

function renderContextRing(value: number | undefined, theme: ThemeMode, surface: SurfacePalette): string {
  if (value == null || !Number.isFinite(value)) {
    return (
      `<g data-context-used="unknown" aria-label="Context usage pending">` +
      `<circle cx="116" cy="25" r="9" fill="${surface.keyMiddle}" fill-opacity=".58" stroke="${surface.title}" stroke-width="3" stroke-opacity=".18"/>` +
      `</g>`
    );
  }
  const percent = Math.max(0, Math.min(100, value));
  const radius = 9;
  const circumference = 2 * Math.PI * radius;
  const dash = (circumference * percent) / 100;
  const color = percent >= 92 ? SIGNAL_COLORS[theme].error : percent >= 80 ? SIGNAL_COLORS[theme].input : surface.title;
  return (
    `<g data-context-used="${Math.round(percent)}" aria-label="Context usage ${Math.round(percent)} percent">` +
    `<circle cx="116" cy="25" r="${radius}" fill="${surface.keyMiddle}" fill-opacity=".58" stroke="${surface.title}" stroke-width="3" stroke-opacity=".14"/>` +
    `<circle cx="116" cy="25" r="${radius}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" stroke-dasharray="${svgNumber(dash, 2)} ${svgNumber(circumference, 2)}" transform="rotate(-90 116 25)"/>` +
    `</g>`
  );
}
