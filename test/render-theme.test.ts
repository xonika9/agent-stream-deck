import assert from "node:assert/strict";
import test from "node:test";
import {
  renderAgentBlackKey,
  renderAgentBlackSvg,
  renderAgentKey,
  renderAgentSvg,
  renderBuiltinKeycap,
  renderFallbackKeycap,
  renderHostTargetKey,
  renderImportedKeycap,
  toDataUrl,
} from "#stream-deck";

test("healthy empty queue positions use a dedicated solid-black data URI", () => {
  const svg = renderAgentBlackSvg();
  assert.equal(
    svg,
    '<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144"><rect width="144" height="144" fill="#000000"/></svg>',
  );
  assert.equal(decodeURIComponent(renderAgentBlackKey().replace(/^data:image\/svg\+xml;charset=utf8,/, "")), svg);
  assert.doesNotMatch(svg, /text|stroke|data-agent|animate|context|host|status/i);
});

test("dark agent tiles use Codex-like charcoal surfaces without pure black", () => {
  const svg = renderAgentSvg(0, "Building dark mode", "thinking", true, 4, "dark");
  assert.match(svg, /data-theme="dark"/);
  assert.match(svg, /#343638/);
  assert.match(svg, /#222426/);
  assert.match(svg, /#F2F2EF/);
  assert.match(svg, /#1683FF/i);
  assert.doesNotMatch(svg, /#000(?:000)?\b/i);
});

test("light and dark agent themes use their own keycap surfaces and title colors", () => {
  const light = renderAgentSvg(0, "Ready", "idle", false, 0, "light");
  const dark = renderAgentSvg(0, "Ready", "idle", false, 0, "dark");
  assert.match(light, /data-theme="light"/);
  assert.deepEqual(keycapStops(light), ["#FFFFFF", "#F0F3F4", "#D6DBDE"]);
  assert.deepEqual(titleFills(light), ["#171C20"]);
  assert.match(dark, /data-theme="dark"/);
  assert.deepEqual(keycapStops(dark), ["#343638", "#2A2C2E", "#222426"]);
  assert.deepEqual(titleFills(dark), ["#F2F2EF"]);
});

test("agent context ring is bounded and can be hidden globally", () => {
  const visible = renderAgentSvg(0, "Context test", "thinking", false, 0, "dark", "M", "ready", 84, true);
  assert.match(visible, /data-context-used="84"/);
  assert.match(visible, /cx="116" cy="25"/);
  assert.match(visible, /data-agent-host="M"><rect x="86" y="16"/);
  assert.match(visible, /#FF9A3D/i);

  const hidden = renderAgentSvg(0, "Context test", "thinking", false, 0, "dark", "M", "ready", 84, false);
  assert.doesNotMatch(hidden, /data-context-used=/);
  assert.match(hidden, /data-agent-host="M"><rect x="106" y="16"/, "without a ring the host badge takes the corner");

  const pending = renderAgentSvg(0, "New task", "idle", false, 0, "dark", "M", "ready", undefined, true);
  assert.match(pending, /data-context-used="unknown"/);

  const empty = renderAgentSvg(0, "Not assigned", "empty", false, 0, "dark", "M", "ready", undefined, true);
  assert.doesNotMatch(empty, /data-context-used=/);

  const zero = renderAgentSvg(0, "Fresh", "idle", false, 0, "dark", "M", "ready", 0, true);
  const zeroRing = /<g data-context-used="0"[\s\S]*?<\/g>/.exec(zero)?.[0] ?? "";
  assert.match(zeroRing, /data-context-used="0"/);
  assert.match(zeroRing, /<circle cx="116" cy="25" r="9"[^>]*stroke-opacity="\.14"\/>/);
  assert.equal(zeroRing.match(/<circle /g)?.length, 1, "a zero-percent context ring keeps only its track");
  assert.doesNotMatch(zeroRing, /stroke-dasharray|stroke-linecap/);
});

test("agent titles are enlarged and all state indicators occupy the upper-left slot", () => {
  const complete = renderAgentSvg(0, "Review changes", "complete", false, 0, "dark", undefined, "ready", 42, true);
  assert.match(complete, /font-size="26\.00"/);
  assert.match(complete, /data-agent-motion="complete"[\s\S]*cx="25" cy="25" r="11"/);
  assert.match(complete, /data-context-used="42"[\s\S]*cx="116" cy="25"/);

  const idle = renderAgentSvg(0, "Ready", "idle", false, 0, "dark");
  assert.match(idle, /font-size="27\.00"/);
  assert.match(idle, /data-agent-motion="idle" cx="25" cy="25" r="6" fill="#FFFFFF"/);

  const working = renderAgentSvg(0, "Building UI", "thinking", false, 4, "dark");
  assert.match(working, /data-agent-motion="working"[\s\S]*x="13" y="19"/);
  assert.match(working, /fill="#FFFFFF" fill-opacity="\.98"/);

  const lightWorking = renderAgentSvg(0, "Building UI", "thinking", false, 4, "light");
  assert.match(lightWorking, /data-agent-motion="working"[\s\S]*fill="#15202A" fill-opacity="\.98"/);

  const nextWorking = renderAgentSvg(1, "Building API", "thinking", false, 4, "dark");
  assert.match(working, /data-agent-motion="working"[\s\S]*<rect x="19\.80" y="21"/);
  assert.match(nextWorking, /data-agent-motion="working"[\s\S]*<rect x="28\.20" y="21"/);

  const input = renderAgentSvg(0, "Needs review", "input", false, 0, "dark");
  assert.match(input, /data-agent-motion="input"[\s\S]*x="19" y="17"/);

  const error = renderAgentSvg(0, "Test failed", "error", false, 0, "dark");
  assert.match(error, /data-agent-motion="error"[\s\S]*cx="25" cy="25" r="11"/);

  const empty = renderAgentSvg(0, "Not assigned", "empty", false, 0, "dark");
  assert.match(empty, /data-agent-motion="empty" x="18" y="23"/);
});

test("long agent titles can use three centered lines", () => {
  const longTitle = renderAgentSvg(0, "Investigate yellow triangle", "thinking", false, 0, "dark");
  assert.match(longTitle, /y="62"[\s\S]*>Investigate<\/text>/);
  assert.match(longTitle, /y="91"[\s\S]*>yellow<\/text>/);
  assert.match(longTitle, /y="120"[\s\S]*>triangle<\/text>/);
  assert.match(longTitle, /font-size="24\.00"/);
});

test("agent titles wrap before reaching the horizontal key edges", () => {
  const title = renderAgentSvg(0, "Building UI", "thinking", false, 0, "dark");
  assert.match(title, /x="72" y="73"[\s\S]*>Building<\/text>/);
  assert.match(title, /x="72" y="107"[\s\S]*>UI<\/text>/);
  assert.doesNotMatch(title, />Building UI<\/text>/);
});

test("agent title wrapping preserves Unicode code points", () => {
  assert.doesNotThrow(() => renderAgentKey(0, "123456789😀abc", "thinking", false, 0, "dark"));
  assert.deepEqual(agentTitleLines("123456789😀abc"), ["123456789😀", "abc"]);
});

test("agent title wrapping keeps grapheme clusters intact at wrap and ellipsis boundaries", () => {
  assert.deepEqual(agentTitleLines("123456789e\u0301abcdef"), ["123456789e\u0301", "abcdef"]);
  assert.deepEqual(agentTitleLines("123456789🇺🇸abc"), ["123456789🇺🇸", "abc"]);
  assert.deepEqual(agentTitleLines("123456789👩🏽‍💻abc"), ["123456789👩🏽‍💻", "abc"]);

  assert.deepEqual(agentTitleLines("alpha beta gamma 12345678e\u0301xyz"), ["alpha beta", "gamma", "12345678e\u0301…"]);
  assert.deepEqual(agentTitleLines("alpha beta gamma 12345678🇺🇸xyz"), ["alpha beta", "gamma", "12345678🇺🇸…"]);
  assert.deepEqual(agentTitleLines("alpha beta gamma 12345678👩🏽‍💻xyz"), ["alpha beta", "gamma", "12345678👩🏽‍💻…"]);
});

test("agent title ASCII wrapping matches the baseline", () => {
  assert.deepEqual(agentTitleLines("1234567890abcdef"), ["1234567890", "abcdef"]);
  assert.deepEqual(agentTitleLines("alpha beta gamma 123456789xyz"), ["alpha beta", "gamma", "123456789…"]);
  assert.deepEqual(agentTitleLines("Investigate yellow triangle"), ["Investigate", "yellow", "triangle"]);
  assert.deepEqual(agentTitleLines("alpha beta gamma delta epsilon"), ["alpha beta", "gamma", "delta…"]);
});

test("agent titles normalize malformed UTF-16 and XML-invalid characters", () => {
  const cases = [
    ["lone high surrogate", "A\uD800B", "A\uFFFDB"],
    ["lone low surrogate", "A\uDC00B", "A\uFFFDB"],
    ["NUL", "A\u0000B", "A B"],
    ["control", "A\u0001B", "A B"],
    ["markup", "A<&>B", "A&lt;&amp;&gt;B"],
    ["emoji", "A😀B", "A😀B"],
  ] as const;
  for (const [name, input, expected] of cases) {
    const svg = renderAgentSvg(0, input, "thinking", false, 0, "dark");
    assert.doesNotThrow(() => renderAgentKey(0, input, "thinking", false, 0, "dark"), name);
    const dataUrl = renderAgentKey(0, input, "thinking", false, 0, "dark");
    const decoded = decodeURIComponent(dataUrl.replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
    assert.equal(decoded, svg, `${name} data URL round-trips`);
    assert.ok(decoded.includes(`>${expected}</text>`), `${name} escaped title`);
    assert.equal(decoded.includes("\u0000"), false, `${name} contains no NUL`);
    assert.equal(decoded.includes("\u0001"), false, `${name} contains no control character`);
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(decoded),
      false,
      `${name} is well-formed UTF-16`,
    );
  }
  assert.match(renderAgentKey(0, "A & B", "thinking", false, 0, "dark"), /<text[^>]*>A &amp; B<\/text>/);
  assert.equal(
    decodeURIComponent(toDataUrl("<svg>A\uD800\u0000B</svg>").replace(/^data:image\/svg\+xml;charset=utf8,/, "")),
    "<svg>A\uFFFD B</svg>",
  );
});

test("user-local monochrome SVGs normalize to an off-white dark glyph", () => {
  const input =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M2 2h20v20H2z" stroke="#000"/></svg>';
  const output = decodeURIComponent(
    renderImportedKeycap(input, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
  );
  assert.match(output, /data-theme="dark"/);
  assert.match(output, /fill="#F2F2EE"/);
  assert.match(output, /stroke="#F2F2EE"/);
  assert.match(output, /translate\(18\.000 18\.000\) scale\(4\.50000\)/);
  assert.doesNotMatch(output, /#000(?:000)?\b/i);
});

const importedGlyph = (attributes: string, theme: "light" | "dark") => {
  const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"${attributes}><path d="M2 2h20v20H2z"/></svg>`;
  const output = decodeURIComponent(
    renderImportedKeycap(icon, theme).replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
  );
  return output.match(/<g data-icon-source="local-user-file"[^>]*>/)?.[0] ?? "";
};

test("imported SVGs without a root fill keep the SVG default of a filled glyph", () => {
  assert.match(importedGlyph("", "light"), / fill="#24292D"/);
  assert.match(importedGlyph("", "dark"), / fill="#F2F2EE"/);
  assert.match(importedGlyph(' fill="none"', "dark"), / fill="none"/);
  assert.match(importedGlyph(' style="fill:none;stroke:#000"', "dark"), / fill="none" stroke="#F2F2EE"/);
  assert.doesNotMatch(importedGlyph("", "dark"), / stroke/);
});

test("imported outline SVGs keep the stroke presentation of their root element", () => {
  assert.match(
    importedGlyph(
      ' fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="bevel"',
      "dark",
    ),
    / fill="none" stroke="#F2F2EE" stroke-width="2" stroke-linecap="round" stroke-linejoin="bevel" /,
  );
  const quoted = importedGlyph(` fill="none" stroke="#f00" stroke-width='1"&lt;'`, "light");
  assert.match(quoted, / stroke="#f00"/, "a colored stroke is not recolored");
  assert.match(quoted, / stroke-width="1&quot;/, "a quote cannot end the attribute early");
});

test("imported SVGs preserve non-monochrome root fills and escape attribute values", () => {
  assert.match(importedGlyph(' fill="#3186FF"', "dark"), / fill="#3186FF" /);
  assert.match(importedGlyph(' fill="#3186FF"', "light"), / fill="#3186FF" /);
  assert.match(importedGlyph(' style="fill:#f00"', "dark"), / fill="#f00" /);
  assert.match(importedGlyph(' fill="#000" style="fill:#f00"', "dark"), / fill="#f00" /);
  assert.match(importedGlyph(' fill="rgb(49, 134, 255)"', "dark"), / fill="rgb\(49, 134, 255\)" /);
  assert.match(importedGlyph(' fill="url(#grad)"', "dark"), / fill="url\(#grad\)" /);
  assert.match(
    importedGlyph(` fill='rgb(1,2,3)" data-injected="1'`, "light"),
    / fill="rgb\(1,2,3\)&quot; data-injected=&quot;1" /,
    "a quote in root fill cannot break out of the fill attribute",
  );
  assert.match(importedGlyph(' fill="url(javascript:alert(1))"', "dark"), / fill="#F2F2EE" /);
  assert.match(importedGlyph(' style="fill:url(https://evil.test/p.svg)"', "dark"), / fill="#F2F2EE" /);
  assert.doesNotMatch(importedGlyph(' fill="url(javascript:alert(1))"', "dark"), /javascript:/i);
  assert.doesNotMatch(importedGlyph(' style="fill:url(https://evil.test/p.svg)"', "dark"), /evil\.test/i);
  assert.match(importedGlyph(' fill=""', "dark"), / fill="#F2F2EE" /);
  assert.match(importedGlyph(' fill="   "', "dark"), / fill="#F2F2EE" /);
  assert.match(importedGlyph(' fill="currentColor"', "dark"), / fill="#F2F2EE" /);
  assert.match(importedGlyph(' fill="#000"', "dark"), / fill="#F2F2EE" /);
  assert.match(importedGlyph(' fill="NONE"', "dark"), / fill="none" /);
  assert.match(importedGlyph(' fill=" none "', "light"), / fill="none" /);
});

test("imported SVGs ignore spoofed root paint inside other attributes or CSS strings", () => {
  const inAriaLabel = importedGlyph(` aria-label=' fill="url(https://evil.test/x#a)"'`, "dark");
  assert.match(inAriaLabel, / fill="#F2F2EE" /);
  assert.doesNotMatch(inAriaLabel, /evil\.test/i);

  const inDataAttr = importedGlyph(` data-meta=' style="fill:url(https://evil.test/x)"'`, "dark");
  assert.match(inDataAttr, / fill="#F2F2EE" /);
  assert.doesNotMatch(inDataAttr, /evil\.test/i);

  const inCssString = importedGlyph(` style="--x: ';fill:url(https://evil.test/x);'"`, "dark");
  assert.match(inCssString, / fill="#F2F2EE" /);
  assert.doesNotMatch(inCssString, /evil\.test/i);
});

test("imported SVGs decode XML entities in root fill and style without double-escaping or truncation", () => {
  assert.match(importedGlyph(' fill="url(&quot;#grad&quot;)"', "dark"), / fill="url\(&quot;#grad&quot;\)" /);
  assert.match(importedGlyph(' style="fill:url(&quot;#grad&quot;)"', "dark"), / fill="url\(&quot;#grad&quot;\)" /);
  assert.match(importedGlyph(` style="fill:url('#grad'); /* c */"`, "dark"), / fill="url\(&apos;#grad&apos;\)" /);
  assert.match(importedGlyph(' fill="&#35;000"', "dark"), / fill="#F2F2EE" /);
  assert.match(importedGlyph(' fill="&#110;one"', "dark"), / fill="none" /);
  assert.match(importedGlyph(' style="fill:#f00;fill:#00f"', "dark"), / fill="#00f" /);
  assert.match(importedGlyph(' style="fill:#f00 !important;fill:#00f"', "dark"), / fill="#f00" /);
});

test("imported SVGs reject nested SVG content and use only the root viewBox", () => {
  const nested =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><svg viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg><path d="M2 2h20v20H2z"/></svg>';
  assert.throws(() => renderImportedKeycap(nested, "dark"), /nested SVG/i);

  const nestedViewBox =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g><svg viewBox="0 0 10 10"/></g></svg>';
  assert.throws(() => renderImportedKeycap(nestedViewBox, "dark"), /nested SVG/i);

  const nestedOnlyViewBox =
    '<svg xmlns="http://www.w3.org/2000/svg"><svg viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg></svg>';
  assert.throws(() => renderImportedKeycap(nestedOnlyViewBox, "dark"), /usable viewBox/i);
});

test("imported SVGs recolor paint without changing IDs, references, or text", () => {
  const input =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<defs><path id="black-arrow" d="M1 1h4"/></defs>' +
    '<use href="#black-arrow" fill="#000"/>' +
    '<path d="M2 2h20" stroke="white" style="fill: black; stroke: #fff; color: white"/>' +
    '<rect width="4" height="4" fill="url(#black-arrow)"/>' +
    '<text fill="white" style="fill: #000">white</text>' +
    "</svg>";
  for (const [theme, glyph] of [
    ["light", "#24292D"],
    ["dark", "#F2F2EE"],
  ] as const) {
    const output = decodeURIComponent(
      renderImportedKeycap(input, theme).replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
    );
    assert.match(output, /id="black-arrow"/);
    assert.match(output, /href="#black-arrow"/);
    assert.match(output, /fill="url\(#black-arrow\)"/);
    assert.match(output, />white<\/text>/);
    assert.match(output, new RegExp(`<use href="#black-arrow" fill="${glyph}"/>`));
    assert.match(output, new RegExp(`stroke="${glyph}" style="fill: ${glyph}; stroke: ${glyph}; color: ${glyph}"`));
    assert.match(output, new RegExp(`<text fill="${glyph}" style="fill: ${glyph}">white</text>`));
  }
});

test("original navigation icons use the same dark keycap system", () => {
  for (const icon of ["back", "forward", "sidebar"] as const) {
    const output = decodeURIComponent(
      renderBuiltinKeycap(icon, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
    );
    assert.match(output, /data-theme="dark"/);
    assert.match(output, /data-icon-source="codex-deck-original"/);
    assert.match(output, /stroke="#F2F2EE"/);
    assert.doesNotMatch(output, /#000(?:000)?\b/i);
  }
});

test("rendered agent titles keep at least 7:1 contrast against every keycap surface stop", () => {
  for (const theme of ["light", "dark"] as const) {
    const svg = renderAgentSvg(0, "Ready", "idle", false, 0, theme);
    const [title] = titleFills(svg);
    const stops = keycapStops(svg);
    assert.ok(title, `${theme} title fill`);
    assert.equal(stops.length, 3, `${theme} keycap gradient`);
    for (const stop of stops) {
      const ratio = contrast(title, stop);
      assert.ok(ratio >= 7, `${theme} title ${title} on ${stop} has contrast ${ratio.toFixed(2)}`);
    }
  }
});

test("missing local assets receive a readable themed fallback", () => {
  const output = decodeURIComponent(
    renderFallbackKeycap("TERM", "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
  );
  assert.match(output, /data-icon-source="fallback-label"/);
  assert.match(output, /font-size="34"/);
  assert.match(output, /font-weight="700"/);
  assert.match(output, />TERM<\/text>/);
  assert.doesNotMatch(output, /#000(?:000)?\b/i);
});

test("host target and affected agent keys expose degraded and offline state", () => {
  const target = decodeURIComponent(
    renderHostTargetKey("MAC", "degraded", "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
  );
  assert.match(target, /data-host-health="degraded"/);
  assert.match(target, />DEGRADED<\/text>/);
  assert.match(target, /#FF9A3D/i);

  const degradedAgent = renderAgentSvg(0, "Last known task", "idle", false, 0, "dark", "M", "degraded");
  assert.match(degradedAgent, /data-agent-host="M"/);
  assert.match(degradedAgent, /data-agent-host-health="degraded"/);
  assert.doesNotMatch(degradedAgent, /data-agent-motion=/);
  assert.doesNotMatch(degradedAgent, /data-context-used=/);
  const offlineAgent = renderAgentSvg(0, "Last known task", "idle", false, 0, "dark", "M", "offline");
  assert.match(offlineAgent, /data-agent-host-health="offline"/);
  assert.doesNotMatch(offlineAgent, /data-agent-motion=/);
});

test("light host target status colors meet accessible contrast while dark colors stay unchanged", () => {
  const light = { ready: "#126B34", degraded: "#8A3E00", offline: "#B91C1C" } as const;
  const dark = { ready: "#35D86B", degraded: "#FF9A3D", offline: "#FF4B61" } as const;
  for (const health of ["ready", "degraded", "offline"] as const) {
    const decode = (theme: "light" | "dark") =>
      decodeURIComponent(renderHostTargetKey("MAC", health, theme).replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
    const lightSvg = decode("light");
    const lightSignal = new RegExp(`data-host-health="${health}"[^>]*stroke="(#[0-9A-F]{6})"`, "i").exec(lightSvg)?.[1];
    assert.equal(lightSignal?.toUpperCase(), light[health]);
    for (const stop of keycapStops(lightSvg)) {
      const ratio = contrast(lightSignal!, stop);
      assert.ok(ratio >= 4.5, `${health} light status ${lightSignal} on ${stop} has contrast ${ratio.toFixed(2)}`);
    }
    const darkSvg = decode("dark");
    const darkSignal = new RegExp(`data-host-health="${health}"[^>]*stroke="(#[0-9A-F]{6})"`, "i").exec(darkSvg)?.[1];
    assert.equal(darkSignal?.toUpperCase(), dark[health]);
    assert.notEqual(lightSignal, darkSignal);
  }
});

function agentTitleLines(title: string): string[] {
  const svg = decodeURIComponent(
    renderAgentKey(0, title, "idle", false, 0, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
  );
  return [...svg.matchAll(/<text x="72" y="(?:62|73|90|91|107|120)"[^>]*>([^<]*)<\/text>/g)].map((match) => match[1]!);
}

function keycapStops(svg: string): string[] {
  const gradient = svg.match(/<linearGradient id="keycap"[^>]*>([\s\S]*?)<\/linearGradient>/)?.[1] ?? "";
  return [...gradient.matchAll(/stop-color="(#[0-9A-F]{6})"/gi)].map((match) => match[1]!);
}

function titleFills(svg: string): string[] {
  return [...svg.matchAll(/<text\b[^>]*\bfill="(#[0-9A-F]{6})"/gi)].map((match) => match[1]!);
}

function contrast(foreground: string, background: string): number {
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (lighter! + 0.05) / (darker! + 0.05);
}

function luminance(hex: string): number {
  const channels = hex
    .match(/[0-9a-f]{2}/gi)!
    .map((value) => Number.parseInt(value, 16) / 255)
    .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

test("imported SVG recolors monochrome CSS paint inside style elements without altering selectors", () => {
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><style>.black-arrow{fill:#000;stroke:black}</style><path class="black-arrow" d="M2 2h20v20H2z"/></svg>';
  const decode = (uri: string) => decodeURIComponent(uri.replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
  const darkSvg = decode(renderImportedKeycap(icon, "dark"));
  assert.match(darkSvg, /\.black-arrow\{fill:#F2F2EE;stroke:#F2F2EE\}/);
  const lightSvg = decode(renderImportedKeycap(icon, "light"));
  assert.match(lightSvg, /\.black-arrow\{fill:#24292D;stroke:#24292D\}/);
});

test("imported SVG keeps a single style opening tag while recoloring CSS", () => {
  const decode = (uri: string) => decodeURIComponent(uri.replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
  const icon = '<svg viewBox="0 0 24 24"><style>.a{fill:#000}</style><path class="a" d="M0 0h24v24H0z"/></svg>';
  const darkSvg = decode(renderImportedKeycap(icon, "dark"));
  assert.equal(darkSvg.match(/<style\b/gi)?.length, 1);
  assert.equal(darkSvg.match(/<\/style>/gi)?.length, 1);
  assert.match(darkSvg, /<style>\.a\{fill:#F2F2EE\}<\/style>/);
  assert.doesNotMatch(darkSvg, /<style><style/);
  const lightSvg = decode(renderImportedKeycap(icon, "light"));
  assert.match(lightSvg, /<style>\.a\{fill:#24292D\}<\/style>/);
});

test("imported SVG strips event handlers from a style opening tag without duplicating it", () => {
  const decode = (uri: string) => decodeURIComponent(uri.replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
  const icon =
    '<svg viewBox="0 0 24 24"><style onload="alert(1)">.a{fill:#000}</style><path class="a" d="M0 0h24v24H0z"/></svg>';
  const output = decode(renderImportedKeycap(icon, "dark"));
  assert.doesNotMatch(output, /onload|alert\(/i);
  assert.equal(output.match(/<style\b/gi)?.length, 1);
  assert.equal(output.match(/<\/style>/gi)?.length, 1);
  assert.doesNotMatch(output, /<style><style/);
  assert.match(output, /<style>\.a\{fill:#F2F2EE\}<\/style>/);
});

test("imported SVG recolors unquoted monochrome paint attributes", () => {
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20H2z" fill=#000 stroke=black/></svg>';
  for (const [theme, glyph] of [
    ["light", "#24292D"],
    ["dark", "#F2F2EE"],
  ] as const) {
    const output = decodeURIComponent(
      renderImportedKeycap(icon, theme).replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
    );
    assert.ok(output.includes(`<path d="M2 2h20v20H2z" fill=${glyph} stroke=${glyph}/>`));
    assert.doesNotMatch(output, /fill=#000|stroke=black/);
  }
});

test("imported SVG preserves comments, CDATA, and processing instructions untouched", () => {
  const rawBlocks = '<!-- fill="#000" --><![CDATA[fill="#000"]]><?xml version="1.0"?>';
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    rawBlocks +
    '<path d="M2 2h20v20H2z" fill="#000"/>' +
    "</svg>";
  const output = decodeURIComponent(
    renderImportedKeycap(icon, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
  );
  assert.ok(output.includes(rawBlocks));
  assert.ok(output.includes('<path d="M2 2h20v20H2z" fill="#F2F2EE"/>'));
});

test("imported SVGs strip scripting elements and inline event handlers", () => {
  const decode = (icon: string, theme: "light" | "dark" = "dark") =>
    decodeURIComponent(renderImportedKeycap(icon, theme).replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)">' +
    '<script>alert("script")</script>' +
    '<script src="https://example.test/x.js" />' +
    "<SCRIPT>alert('upper')</SCRIPT>" +
    '<foreignObject width="10" height="10"><div onclick="alert(2)">foreign</div></foreignObject>' +
    '<foreignObject><svg><path d="M0 0h1v1H0z"/></svg></foreignObject>' +
    '<foreignObject width="2" height="2"/>' +
    '<path d="M2 2h20v20H2z" onclick="alert(3)" onclick=alert(4) fill="#000"/>' +
    '<circle cx="12" cy="12" r="5" fill="currentColor"/>' +
    "</svg>";
  for (const theme of ["light", "dark"] as const) {
    const output = decode(icon, theme);
    assert.doesNotMatch(output, /script|foreignobject|onload|onclick|alert\(/i);
    assert.doesNotMatch(output, /foreign/);
    assert.match(output, new RegExp(`<path d="M2 2h20v20H2z" fill="${theme === "dark" ? "#F2F2EE" : "#24292D"}"/>`));
    assert.match(
      output,
      new RegExp(`<circle cx="12" cy="12" r="5" fill="${theme === "dark" ? "#F2F2EE" : "#24292D"}"/>`),
    );
  }
});

test("imported SVGs strip a script containing CDATA close-tag text without leaving fragments", () => {
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<script><![CDATA[const end = "</script>";]]></script>' +
    '<path d="M2 2h20v20H2z" fill="#000"/>' +
    "</svg>";
  const output = decodeURIComponent(
    renderImportedKeycap(icon, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
  );
  assert.doesNotMatch(output, /script|const end|\]\]>/i);
  assert.equal(output.includes('";'), false);
  assert.match(output, /<path d="M2 2h20v20H2z" fill="#F2F2EE"\/>/);
});

test("imported SVGs strip dangerous links while keeping safe references and shapes", () => {
  const decode = (icon: string) =>
    decodeURIComponent(renderImportedKeycap(icon, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<defs><path id="shape" d="M1 1h4"/></defs>' +
    '<use href="javascript:alert(1)"/>' +
    '<use xlink:href="  JavaScript:alert(2)"/>' +
    '<use href="vbscript:msgbox(1)"/>' +
    '<use xlink:href=" DATA:text/html,<script>alert(3)</script>"/>' +
    '<a xlink:href="https://example.test"><rect width="4" height="4"/></a>' +
    '<use href="#shape" fill="#000"/>' +
    "</svg>";
  const output = decode(icon);
  assert.doesNotMatch(output, /javascript:|vbscript:|data:text\/html/i);
  assert.doesNotMatch(output, /<script>/i);
  assert.match(output, /<use href="#shape" fill="#F2F2EE"\/>/);
  assert.match(output, /<a xlink:href="https:\/\/example\.test"><rect width="4" height="4"\/><\/a>/);
  assert.match(output, /<path id="shape" d="M1 1h4"\/>/);
});

test("imported SVGs strip obfuscated dangerous href schemes and active data URIs", () => {
  const decode = (icon: string) =>
    decodeURIComponent(renderImportedKeycap(icon, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink" viewBox="0 0 24 24">' +
    '<defs><path id="shape" d="M1 1h4"/></defs>' +
    '<use href="&#106;avascript:alert(1)"/>' +
    '<use href="&#x6a;avascript:alert(2)"/>' +
    '<use xlink:href="java&#x09;script:alert(3)"/>' +
    '<use href="java&#10;script&#58;alert(4)"/>' +
    '<use href="&#0000106;avascript:alert(5)"/>' +
    '<use href="&#106avascript:alert(51)"/>' +
    '<use href="java&Tab;script&colon;alert(6)"/>' +
    '<use href="java\tscript:alert(7)"/>' +
    '<use href="java\nscript:alert(8)"/>' +
    '<use xlink:href="java\rscript:alert(9)"/>' +
    '<use href="\u0001vb\tscript:msgbox(1)"/>' +
    '<use x:href="javascript:alert(11)"/>' +
    '<use href="data:application/xhtml+xml,&lt;html/&gt;"/>' +
    '<use xlink:href="data:image/svg+xml,&lt;svg/&gt;"/>' +
    '<use href="data:image/svg+xml;base64,PHN2Zy8+"/>' +
    '<use href="data:\timage/svg+xml,&lt;svg/&gt;"/>' +
    '<use href="&#100;ata:application/xhtml+xml,&lt;html/&gt;"/>' +
    '<use href="data:text/xml,&lt;svg/&gt;"/>' +
    '<use href="data:text/javascript,alert(10)"/>' +
    '<use href="#shape" fill="#000"/>' +
    '<a xlink:href="https://example.test/docs?a=1&amp;b=2"><rect width="4" height="4"/></a>' +
    '<a href="&#999999999999;safe"><rect width="1" height="1"/></a>' +
    '<image href="data:image/png;base64,iVBORw0KGgo=" width="4" height="4"/>' +
    "</svg>";
  const output = decode(icon);
  assert.doesNotMatch(
    output,
    /javascript|vbscript|alert\(|msgbox|xhtml\+xml|image\/svg\+xml|data:text\/xml|data:text\/javascript|&#106;|&#106a|&#x6a;|&#x09;|&#100;/i,
  );
  assert.match(output, /<use href="#shape" fill="#F2F2EE"\/>/);
  assert.match(output, /<a xlink:href="https:\/\/example\.test\/docs\?a=1&amp;b=2"><rect width="4" height="4"\/><\/a>/);
  assert.match(output, /<image href="data:image\/png;base64,iVBORw0KGgo=" width="4" height="4"\/>/);
});

test("imported SVGs strip dangerous style vectors while preserving legitimate SVG CSS", () => {
  const decode = (icon: string) =>
    decodeURIComponent(renderImportedKeycap(icon, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<defs><linearGradient id="grad"><stop stop-color="#000"/></linearGradient><clipPath id="clip-1"/><filter id="fx"/></defs>' +
    "<style>" +
    '/* <" */' +
    '@import url("https://evil.test/x.css");' +
    "@import 'https://evil.test/y.css';" +
    '@\\69 mport url("https://evil.test/escaped.css");' +
    '&#64;import url("https://evil.test/entity.css");' +
    '@imp<![CDATA[ort]]> url("https://evil.test/cdata-split.css");' +
    ".bad-js { fill: url(javascript:alert(1)); stroke: #000; }" +
    ".bad-ent { fill: url(&#106;avascript:alert(11)); }" +
    ".bad-esc { fill: url(\\6a avascript:alert(2)); }" +
    '.bad-cont { fill: url("java\\\nscript:alert(12)"); }' +
    '.bad-data { fill: url("data:image/svg+xml,<svg/>"); }' +
    '.bad-data-b64 { fill: url("data:image/svg+xml;base64,PHN2Zy8+"); }' +
    '.bad-ext { background-image: url("https://evil.test/track.png"); }' +
    ".bad-expr { width: expression(alert(3)); color: #fff; }" +
    ".bad-expr-esc { width: expr/*c*/\\65 ssion(alert(4)); }" +
    ".bad-ie { behavior: url(xss.htc); -moz-binding: url(xss.xml#x); }" +
    '.bad-set { background: image-set("https://evil.test/x.png" 1x); background-image: -moz-image-set("https://evil.test/m.png" 1x); list-style-image: image("https://evil.test/i.png"); }' +
    "@media screen { .m { fill: #000; background: url(javascript:alert(5)); } }" +
    ".safe { fill: url(#grad); stroke: #000; stroke-width: 2; transform: translate(1px, 2px); color: #1683FF; }" +
    ".safe-quoted { clip-path: url(\"#clip-1\"); filter: url('#fx'); }" +
    "</style>" +
    '<style><![CDATA[@import url("https://evil.test/cdata.css"); .cdata-bad{fill:url(javascript:alert(6))} .cdata-safe{fill:#000}]]></style>' +
    '<path class="safe" d="M2 2h20v20H2z" fill="url(#grad)"/>' +
    '<path d="M1 1h2" fill="url(javascript:alert(7))" style="fill: #000; width: expression(alert(8)); background: url(&#106;avascript:alert(9)); background-image: image(\'https://evil.test/inline-img.png\'); list-style-image: -moz-image-set(\'https://evil.test/inline-moz.png\' 1x)"/>' +
    "</svg>";
  const output = decode(icon);
  assert.doesNotMatch(
    output,
    /@import|evil\.test|javascript:|expression|alert\(|behavior|-moz-binding|image-set|image\(|xss\.htc|xss\.xml|image\/svg\+xml/i,
  );
  assert.match(output, /\.bad-js\s*\{\s*stroke:\s*#F2F2EE;\s*\}/);
  assert.match(output, /\.bad-expr\s*\{\s*color:\s*#F2F2EE;\s*\}/);
  assert.match(output, /@media screen\s*\{\s*\.m\s*\{\s*fill:\s*#F2F2EE;\s*\}\s*\}/);
  assert.match(
    output,
    /\.safe\s*\{\s*fill:\s*url\(#grad\);\s*stroke:\s*#F2F2EE;\s*stroke-width:\s*2;\s*transform:\s*translate\(1px, 2px\);\s*color:\s*#1683FF;\s*\}/,
  );
  assert.match(output, /\.safe-quoted\s*\{\s*clip-path:\s*url\("#clip-1"\);\s*filter:\s*url\('#fx'\);\s*\}/);
  assert.match(output, /\.cdata-safe\{fill:#F2F2EE\}/);
  assert.match(output, /<path class="safe" d="M2 2h20v20H2z" fill="url\(#grad\)"\/>/);
  assert.match(output, /<path d="M1 1h2" style="fill: #F2F2EE;"\/>/);
});

test("imported SVGs neutralize CDATA closing-tag breakout inside style elements", () => {
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    "<style><![CDATA[</style><script>alert(1)</script>]]>.a{fill:#000}</style>" +
    '<path class="a" d="M2 2h20v20H2z"/>' +
    "</svg>";
  const output = decodeURIComponent(
    renderImportedKeycap(icon, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
  );
  assert.doesNotMatch(output, /<script\b/i);
  assert.match(output, /\.a\{fill:#F2F2EE\}/);
});

test("imported SVGs strip dangerous SMIL animations while preserving benign animations", () => {
  const decode = (icon: string) =>
    decodeURIComponent(renderImportedKeycap(icon, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:svg="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<defs><linearGradient id="grad"><stop stop-color="#000"/></linearGradient></defs>' +
    '<a><set attributeName="href" to="javascript:alert(1)"/><rect width="2" height="2"/></a>' +
    '<use href="#grad"><animate attributeName="xlink:href" values="#grad; javascript:alert(2)" dur="1s"/></use>' +
    '<svg:set attributeName="&#104;ref" to="data:text/html,&lt;script&gt;alert(3)&lt;/script&gt;"/>' +
    '<set attributeName="onclick" to="alert(4)"/>' +
    '<animate attributeName="&#111;nload" to="alert(5)"><desc>hidden-smil</desc></animate>' +
    '<set attributeName="style" to="fill: url(https://evil.test/style.svg)"/>' +
    '<animate attributeName="fill" values="#000; url(https://evil.test/fill.svg)" dur="1s"/>' +
    '<animate attributeName="fill" values="/*; url(https://evil.test/comment-split.svg); */" dur="1s"/>' +
    '<animateColor attributeName="stroke" from="url(#grad)" to="url(javascript:alert(6))" dur="1s"/>' +
    '<set attributeName="filter" to="url(&#104;ttps://evil.test/filter.svg)"/>' +
    '<set attributeName="behavior" to="url(xss.htc)"/>' +
    '<circle cx="12" cy="12" r="5" fill="#000">' +
    '<animate attributeName="opacity" from="0.2" to="1" dur="1.5s" repeatCount="indefinite" onbegin="alert(7)"/>' +
    '<animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="2s" repeatCount="indefinite"/>' +
    '<animate attributeName="fill" values="url(#grad); #1683FF" dur="2s"/>' +
    "</circle>" +
    "</svg>";
  const output = decode(icon);
  assert.doesNotMatch(
    output,
    /javascript:|evil\.test|alert\(|hidden-smil|xss\.htc|data:text\/html|onbegin|onclick|onload|attributeName="href"|attributeName="xlink:href"|attributeName="style"|attributeName="behavior"|attributeName="filter"/i,
  );
  assert.match(output, /<animate attributeName="opacity" from="0\.2" to="1" dur="1\.5s" repeatCount="indefinite"\/>/);
  assert.match(
    output,
    /<animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="2s" repeatCount="indefinite"\/>/,
  );
  assert.match(output, /<animate attributeName="fill" values="url\(#grad\); #1683FF" dur="2s"\/>/);
  assert.match(output, /<circle cx="12" cy="12" r="5" fill="#F2F2EE">/);
});

test("imported SVGs strip SVG Tiny handler elements and DTD declarations", () => {
  const decode = (icon: string) =>
    decodeURIComponent(renderImportedKeycap(icon, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
  const icon =
    '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">' +
    '<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> <!ENTITY tricky "]"> <!-- ] --> ]>' +
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<!ENTITY inline "bad">' +
    '<handler type="application/ecmascript" ev:event="load">alert(1)</handler>' +
    "<HANDLER>alert(2)</HANDLER>" +
    '<svg:handler ev:event="click"><![CDATA[</svg:handler>alert(3)]]></svg:handler>' +
    '<handler ev:event="load"/>' +
    '<path d="M2 2h20v20H2z" fill="#000"/>' +
    "</svg>";
  const output = decode(icon);
  assert.doesNotMatch(output, /<!DOCTYPE|<!ENTITY|xxe|tricky|handler|alert\(/i);
  assert.doesNotMatch(output, /\]>/);
  assert.match(output, /<path d="M2 2h20v20H2z" fill="#F2F2EE"\/>/);
});

test("imported SVGs skip comments, CDATA, and processing instructions when locating SVG boundaries", () => {
  const decode = (icon: string) =>
    decodeURIComponent(renderImportedKeycap(icon, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
  const icon =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    "<?xml-stylesheet title=\"<svg viewBox='0 0 1 1'>\"?>" +
    '<!-- exported from <svg viewBox="0 0 1 1"> editor -->' +
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    "<!-- </svg> <svg> -->" +
    "<![CDATA[</svg><svg>]]>" +
    "<?note </svg> <svg> ?>" +
    '<path d="M2 2h20v20H2z" fill="#000"/>' +
    "</svg>";
  const output = decode(icon);
  assert.match(output, /<!-- <\/svg> <svg> -->/);
  assert.match(output, /<!\[CDATA\[<\/svg><svg>\]\]>/);
  assert.match(output, /<\?note <\/svg> <svg> \?>/);
  assert.match(output, /<path d="M2 2h20v20H2z" fill="#F2F2EE"\/>/);

  const nestedPrefixed =
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<g><svg:svg viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg:svg></g>' +
    "</svg>";
  assert.throws(() => renderImportedKeycap(nestedPrefixed, "dark"), /nested SVG/i);
});

test("imported SVGs recolor prefixed style elements and styles containing closing-tag text in comments or strings", () => {
  const decode = (icon: string, theme: "light" | "dark" = "dark") =>
    decodeURIComponent(renderImportedKeycap(icon, theme).replace(/^data:image\/svg\+xml;charset=utf8,/, ""));
  const prefixed =
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<svg:style>.a{fill:#000;stroke:white;background:url("https://evil.test/x.png")}</svg:style>' +
    '<path class="a" d="M2 2h20v20H2z"/>' +
    "</svg>";
  const prefixedOutput = decode(prefixed, "dark");
  assert.doesNotMatch(prefixedOutput, /evil\.test/i);
  assert.match(prefixedOutput, /<svg:style>\.a\{fill:#F2F2EE;stroke:#F2F2EE;\}<\/svg:style>/);

  const commentClose =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    "<style>/* </style> */ .a{fill:#000}</style>" +
    '<path class="a" d="M2 2h20v20H2z"/>' +
    "</svg>";
  const commentOutput = decode(commentClose, "dark");
  assert.match(commentOutput, /<style>\s*\.a\{fill:#F2F2EE\}<\/style>/);
  assert.equal(commentOutput.match(/<\/style>/gi)?.length, 1);

  const stringClose =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<style>.note{content:"</style><script>alert(1)</script>"} .a{fill:#000}</style>' +
    '<path class="a" d="M2 2h20v20H2z"/>' +
    "</svg>";
  const stringOutput = decode(stringClose, "dark");
  assert.doesNotMatch(stringOutput, /<script\b/i);
  assert.match(stringOutput, /\.a\{fill:#F2F2EE\}/);
  assert.equal(stringOutput.match(/<\/style>/gi)?.length, 1);

  const trailingBackslash =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    "<style>.a{fill:#000}\\</style>" +
    '<path class="a" d="M2 2h20v20H2z" fill="#000"/>' +
    "</svg>";
  const trailingBackslashOutput = decode(trailingBackslash, "dark");
  assert.match(trailingBackslashOutput, /<style>\.a\{fill:#F2F2EE\}\\<\/style>/);
  assert.match(trailingBackslashOutput, /<path class="a" d="M2 2h20v20H2z" fill="#F2F2EE"\/>/);

  const unclosedComments =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    `<style>${"/*a".repeat(20_000)}</style>` +
    '<path d="M2 2h20v20H2z" fill="#000"/>' +
    "</svg>";
  const start = performance.now();
  const unclosedCommentsOutput = decode(unclosedComments, "dark");
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 1000, `expected linear-time style scan, took ${elapsedMs.toFixed(1)}ms`);
  assert.match(unclosedCommentsOutput, /<style><\/style>/);
  assert.match(unclosedCommentsOutput, /<path d="M2 2h20v20H2z" fill="#F2F2EE"\/>/);

  const unclosedQuotes =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    `<style>.a{fill:#000} ${'"\\'.repeat(20_000)}</style>` +
    '<path d="M2 2h20v20H2z" fill="#000"/>' +
    "</svg>";
  const quoteStart = performance.now();
  const unclosedQuotesOutput = decode(unclosedQuotes, "dark");
  const quoteElapsedMs = performance.now() - quoteStart;
  assert.ok(quoteElapsedMs < 1000, `expected linear-time quote scan, took ${quoteElapsedMs.toFixed(1)}ms`);
  assert.match(unclosedQuotesOutput, /<path d="M2 2h20v20H2z" fill="#F2F2EE"\/>/);
});

test("imported SVG restricts external href on image, feImage, and use while preserving anchors and local refs", () => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24">' +
    '<defs><path id="dot" d="M2 2h4v4H2z" fill="#000"/></defs>' +
    '<image href="https://example.test/a.png" width="4" height="4"/>' +
    '<image xlink:href="http://example.test/b.png" width="4" height="4"/>' +
    '<feImage href="file:///etc/passwd"/>' +
    '<use href="//evil.test/s.svg#dot"/>' +
    '<use xlink:href="other.svg#dot"/>' +
    '<use href="#dot"/>' +
    '<image href="data:image/png;base64,iVBORw0KGgo=" width="4" height="4"/>' +
    '<a xlink:href="https://example.test"><path d="M8 8h8v8H8z" fill="#000"/></a>' +
    "</svg>";
  const output = decodeURIComponent(
    renderImportedKeycap(svg, "dark").replace(/^data:image\/svg\+xml;charset=utf8,/, ""),
  );
  assert.doesNotMatch(output, /example\.test\/[ab]\.png/i);
  assert.doesNotMatch(output, /file:\/\/\/etc\/passwd/i);
  assert.doesNotMatch(output, /evil\.test/i);
  assert.doesNotMatch(output, /other\.svg#dot/i);
  assert.match(output, /<use href="#dot"\/>/);
  assert.match(output, /<image href="data:image\/png;base64,iVBORw0KGgo="/);
  assert.match(output, /<a xlink:href="https:\/\/example\.test">/);
});
