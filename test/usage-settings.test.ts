import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

type FakeSelect = {
  value: string;
  checked: boolean;
  innerHTML: string;
  listeners: Map<string, (event: { target: FakeSelect }) => void>;
  addEventListener: (type: string, listener: (event: { target: FakeSelect }) => void) => void;
};

function fakeSelect(): FakeSelect {
  const element: FakeSelect = {
    value: "",
    checked: false,
    innerHTML: "",
    listeners: new Map(),
    addEventListener: (type, listener) => element.listeners.set(type, listener),
  };
  return element;
}

async function loadInspector(page: string, ids: string[]) {
  const [html, sharedScript] = await Promise.all([
    readFile(new URL(`../static/property-inspector/${page}`, import.meta.url), "utf8"),
    readFile(new URL("../static/property-inspector/shared.js", import.meta.url), "utf8"),
  ]);
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script, `${page} inspector script`);
  const elements = new Map<string, FakeSelect>();
  for (const id of ids) elements.set(id, fakeSelect());
  const sockets: FakeWebSocket[] = [];
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 0;
    sent: Array<Record<string, unknown>> = [];
    listeners = new Map<string, (event: { data?: string }) => void>();
    constructor(readonly url: string) {
      sockets.push(this);
    }
    addEventListener(type: string, listener: (event: { data?: string }) => void): void {
      this.listeners.set(type, listener);
    }
    send(data: string): void {
      this.sent.push(JSON.parse(data));
    }
    open(): void {
      this.readyState = FakeWebSocket.OPEN;
      this.listeners.get("open")?.({});
    }
    receive(data: string): void {
      this.listeners.get("message")?.({ data });
    }
    receiveEvent(event: unknown): void {
      this.receive(JSON.stringify(event));
    }
  }
  const window: {
    connectElgatoStreamDeckSocket?: (
      port: number,
      uuid: string,
      registerEvent: string,
      info: unknown,
      actionInfo: string,
    ) => void;
    StreamDeckInspector?: {
      optionHtml: (options: Array<[string, string]>, selected: string) => string;
    };
  } = {};
  const context = {
    window,
    WebSocket: FakeWebSocket,
    document: { getElementById: (id: string) => elements.get(id) ?? null },
  };
  runInNewContext(sharedScript, context);
  runInNewContext(script, context);
  const element = (id: string): FakeSelect => elements.get(id)!;
  const connectRaw = (actionInfo: string, platform = "mac"): FakeWebSocket => {
    window.connectElgatoStreamDeckSocket?.(
      28196,
      "inspector-context",
      "registerPropertyInspector",
      // Stream Deck passes both info and actionInfo as JSON strings.
      JSON.stringify({ application: { platform } }),
      actionInfo,
    );
    const socket = sockets.at(-1);
    assert.ok(socket, "inspector opened a socket");
    socket.open();
    return socket;
  };
  const connect = (settings: Record<string, unknown> = {}, platform = "mac"): FakeWebSocket =>
    connectRaw(JSON.stringify({ context: "action-context", payload: { settings } }), platform);
  const change = (id: string, value: string): void => {
    element(id).value = value;
    element(id).listeners.get("change")?.({ target: element(id) });
  };
  const toggle = (id: string, checked: boolean): void => {
    element(id).checked = checked;
    element(id).listeners.get("change")?.({ target: element(id) });
  };
  const settingsSent = (socket: FakeWebSocket): Array<Record<string, unknown>> =>
    socket.sent
      .filter((message) => message.event === "setSettings")
      .map((message) => {
        // Stream Deck ignores inspector commands that carry the action context instead of the inspector UUID.
        assert.equal(message.context, "inspector-context");
        return message.payload as Record<string, unknown>;
      });
  return { html, element, connect, connectRaw, change, toggle, settingsSent, inspector: window.StreamDeckInspector! };
}

test("usage limit keeps legacy mode and offers only the source windows", async () => {
  const { element, connect, settingsSent } = await loadInspector("usage-limit.html", ["source", "mode", "remaining"]);
  const socket = connect({ mode: "weekly" });
  assert.equal(element("source").value, "codex-auto");
  assert.equal(element("mode").value, "weekly");
  assert.match(element("source").innerHTML, /value="codex-auto"/);
  assert.match(element("source").innerHTML, /value="t3-opencode"/);
  assert.match(element("source").innerHTML, /value="t3-antigravity"/);
  assert.match(element("mode").innerHTML, /value="weekly"/);
  assert.doesNotMatch(element("mode").innerHTML, /weekly-fable/);
  assert.doesNotMatch(element("mode").innerHTML, /monthly/);
  assert.deepEqual(settingsSent(socket), [], "a valid legacy mode is not rewritten");
});

test("usage limit adds Fable when switching to T3 Claude and saves the source", async () => {
  const { element, connect, change, settingsSent } = await loadInspector("usage-limit.html", [
    "source",
    "mode",
    "remaining",
  ]);
  const socket = connect({ source: "codex-auto", mode: "weekly" });
  change("source", "t3-claude");
  assert.match(element("mode").innerHTML, /value="weekly-fable"/);
  assert.equal(element("mode").value, "weekly", "an offered window is kept");
  assert.deepEqual(settingsSent(socket).at(-1), { source: "t3-claude", mode: "weekly" });
});

test("usage limit resets an unoffered window to Automatic and saves it", async () => {
  const { element, connect, change, settingsSent } = await loadInspector("usage-limit.html", [
    "source",
    "mode",
    "remaining",
  ]);
  const socket = connect({ source: "t3-claude", mode: "weekly-fable" });
  assert.equal(element("mode").value, "weekly-fable");
  change("source", "t3-codex");
  assert.equal(element("mode").value, "auto");
  assert.deepEqual(settingsSent(socket).at(-1), { source: "t3-codex", mode: "auto" });
});

test("usage limit hides T3 sources on Windows", async () => {
  const { element, connect } = await loadInspector("usage-limit.html", ["source", "mode", "remaining"]);
  connect({ source: "codex-auto", mode: "weekly" }, "windows");
  assert.doesNotMatch(element("source").innerHTML, /t3-/);
  assert.match(element("source").innerHTML, /value="codex-bar"/);
});

test("usage overview defaults to the two Codex bars without an Automatic option", async () => {
  const { element, connect, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  const socket = connect({});
  assert.equal(element("source").value, "codex-auto");
  assert.equal(element("top").value, "five-hour");
  assert.equal(element("bottom").value, "weekly");
  for (const id of ["top", "bottom"]) {
    assert.doesNotMatch(element(id).innerHTML, /value="auto"/);
    assert.match(element(id).innerHTML, /value="five-hour"/);
    assert.match(element(id).innerHTML, /value="weekly"/);
  }
  assert.deepEqual(settingsSent(socket), [], "defaults are not rewritten");
});

test("usage overview adds Monthly for T3 OpenCode and resets an unoffered top bar", async () => {
  const { element, connect, change, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  const socket = connect({ source: "t3-opencode", topWindow: "monthly", bottomWindow: "weekly" });
  assert.equal(element("top").value, "monthly");
  assert.match(element("top").innerHTML, /value="monthly"/);
  change("source", "t3-claude");
  assert.match(element("top").innerHTML, /value="weekly-fable"/);
  assert.equal(element("top").value, "five-hour", "the unoffered Monthly top resets to 5 hours");
  assert.equal(element("bottom").value, "weekly");
  assert.deepEqual(settingsSent(socket).at(-1), {
    source: "t3-claude",
    topWindow: "five-hour",
    bottomWindow: "weekly",
  });
});

test("Antigravity offers the shared Claude & GPT windows only for its own source", async () => {
  const { element, connect, change, settingsSent } = await loadInspector("usage-limit.html", [
    "source",
    "mode",
    "remaining",
  ]);
  const socket = connect({ source: "t3-antigravity", mode: "weekly-shared" });
  assert.equal(element("mode").value, "weekly-shared");
  assert.match(element("mode").innerHTML, /value="five-hour-shared"/);
  assert.deepEqual(settingsSent(socket), [], "a valid shared window is not rewritten");
  change("source", "t3-claude");
  assert.doesNotMatch(element("mode").innerHTML, /-shared/);
  assert.equal(element("mode").value, "auto");
});

test("usage limit saves the corrected stale window on open", async () => {
  const { connect, settingsSent } = await loadInspector("usage-limit.html", ["source", "mode", "remaining"]);
  const socket = connect({ source: "t3-codex", mode: "weekly-fable" });
  assert.deepEqual(settingsSent(socket), [{ source: "t3-codex", mode: "auto" }]);
});

test("usage overview saves the corrected stale source on open", async () => {
  const { element, connect, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  const socket = connect({ source: "t3-claude" }, "windows");
  assert.equal(element("source").value, "codex-auto");
  assert.deepEqual(settingsSent(socket), [{ source: "codex-auto", topWindow: "five-hour", bottomWindow: "weekly" }]);
});

test("usage overview hides T3 sources on Windows", async () => {
  const { element, connect } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  connect({}, "windows");
  assert.doesNotMatch(element("source").innerHTML, /t3-/);
});

test("usage limit reflects the saved Show remaining choice", async () => {
  const { element, connect, settingsSent } = await loadInspector("usage-limit.html", ["source", "mode", "remaining"]);
  const socket = connect({ source: "codex-auto", mode: "weekly", showRemaining: true });
  assert.equal(element("remaining").checked, true);
  assert.deepEqual(settingsSent(socket), [], "a saved choice is not rewritten");
});

test("usage limit leaves Show remaining unchecked and saves nothing without the field", async () => {
  const { element, connect, settingsSent } = await loadInspector("usage-limit.html", ["source", "mode", "remaining"]);
  const socket = connect({ source: "codex-auto", mode: "weekly" });
  assert.equal(element("remaining").checked, false);
  assert.deepEqual(settingsSent(socket), []);
});

test("usage limit saves Show remaining beside the other settings", async () => {
  const { connect, toggle, settingsSent } = await loadInspector("usage-limit.html", ["source", "mode", "remaining"]);
  const socket = connect({ source: "t3-codex", mode: "weekly", futureSetting: 7 });
  toggle("remaining", true);
  assert.deepEqual(settingsSent(socket).at(-1), {
    source: "t3-codex",
    mode: "weekly",
    futureSetting: 7,
    showRemaining: true,
  });
  toggle("remaining", false);
  assert.deepEqual(settingsSent(socket).at(-1), {
    source: "t3-codex",
    mode: "weekly",
    futureSetting: 7,
    showRemaining: false,
  });
});

test("usage overview reflects and saves the Show remaining choice", async () => {
  const { element, connect, toggle, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  const socket = connect({ source: "codex-auto", topWindow: "five-hour", bottomWindow: "weekly", showRemaining: true });
  assert.equal(element("remaining").checked, true);
  assert.deepEqual(settingsSent(socket), [], "a saved choice is not rewritten");
  toggle("remaining", false);
  assert.deepEqual(settingsSent(socket).at(-1), {
    source: "codex-auto",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    showRemaining: false,
  });
});

test("usage overview offers the three layouts and reflects the saved one", async () => {
  const { html, element, connect, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  // The fake DOM hands out elements by id, so the page markup itself is checked here.
  assert.match(html, /<span>Layout<\/span>/);
  assert.match(html, /<select id="layout"><\/select>/);
  const socket = connect({
    source: "codex-auto",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    overviewLayout: "split",
  });
  assert.equal(element("layout").value, "split");
  assert.match(element("layout").innerHTML, /value="bars"[^>]*>Bars</);
  assert.match(element("layout").innerHTML, /value="rings"[^>]*>Two rings</);
  assert.match(element("layout").innerHTML, /value="split"[^>]*>Split ring</);
  assert.deepEqual(settingsSent(socket), [], "a saved layout is not rewritten");
});

test("usage overview shows Bars without a saved layout and writes nothing", async () => {
  const { element, connect, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  const socket = connect({});
  assert.equal(element("layout").value, "bars");
  assert.deepEqual(settingsSent(socket), [], "the default layout is not written on open");
});

test("usage overview shows Bars for an unknown layout and writes nothing", async () => {
  const { element, connect, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  const socket = connect({
    source: "codex-auto",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    overviewLayout: "stacked",
  });
  assert.equal(element("layout").value, "bars");
  assert.deepEqual(settingsSent(socket), [], "an unknown layout is not rewritten on open");
});

test("usage overview saves the chosen layout beside the other settings", async () => {
  const { connect, change, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  const socket = connect({
    source: "codex-auto",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    futureSetting: 7,
  });
  change("layout", "rings");
  assert.deepEqual(settingsSent(socket).at(-1), {
    source: "codex-auto",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    futureSetting: 7,
    overviewLayout: "rings",
  });
});

test("usage overview keeps the chosen layout when the source changes", async () => {
  const { element, connect, change, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  const socket = connect({ source: "codex-auto", topWindow: "five-hour", bottomWindow: "weekly" });
  change("layout", "split");
  change("source", "t3-claude");
  assert.equal(element("layout").value, "split");
  assert.deepEqual(settingsSent(socket).at(-1), {
    source: "t3-claude",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    overviewLayout: "split",
  });
});

test("usage overview leaves Show remaining unchecked and saves nothing without the field", async () => {
  const { element, connect, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  const socket = connect({ source: "codex-auto", topWindow: "five-hour", bottomWindow: "weekly" });
  assert.equal(element("remaining").checked, false);
  assert.deepEqual(settingsSent(socket), []);
});

test("usage limit applies current settings updates without echoing and ignores malformed or foreign events", async () => {
  const { element, connect, toggle, settingsSent } = await loadInspector("usage-limit.html", [
    "source",
    "mode",
    "remaining",
  ]);
  const socket = connect({ source: "codex-auto", mode: "weekly", futureSetting: 1 });
  socket.sent = [];
  socket.receiveEvent({
    event: "didReceiveSettings",
    context: "action-context",
    payload: { settings: { source: "t3-claude", mode: "weekly-fable", showRemaining: true, futureSetting: 7 } },
  });
  assert.equal(element("source").value, "t3-claude");
  assert.equal(element("mode").value, "weekly-fable");
  assert.equal(element("remaining").checked, true);
  socket.receive("not json");
  socket.receiveEvent({ event: "didReceiveSettings", context: "action-context" });
  socket.receiveEvent({ event: "didReceiveSettings", context: "action-context", payload: { settings: null } });
  socket.receiveEvent({ event: "didReceiveSettings", context: "action-context", payload: { settings: ["bogus"] } });
  socket.receiveEvent({
    event: "didReceiveGlobalSettings",
    context: "action-context",
    payload: { settings: { source: "codex-bar", mode: "auto", showRemaining: false } },
  });
  socket.receiveEvent({
    event: "didReceiveSettings",
    context: "other-action-context",
    payload: { settings: { source: "codex-bar", mode: "auto", showRemaining: false } },
  });
  assert.equal(element("source").value, "t3-claude");
  assert.equal(element("mode").value, "weekly-fable");
  assert.equal(element("remaining").checked, true);
  assert.deepEqual(socket.sent, [], "receiving settings does not echo a save");
  toggle("remaining", false);
  assert.deepEqual(settingsSent(socket), [
    { source: "t3-claude", mode: "weekly-fable", futureSetting: 7, showRemaining: false },
  ]);
});

test("usage overview applies current settings updates without echoing and ignores malformed or foreign events", async () => {
  const { element, connect, toggle, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  const socket = connect({
    source: "codex-auto",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    futureSetting: 1,
  });
  socket.sent = [];
  socket.receiveEvent({
    event: "didReceiveSettings",
    context: "action-context",
    payload: {
      settings: {
        source: "t3-opencode",
        topWindow: "monthly",
        bottomWindow: "weekly",
        overviewLayout: "split",
        showRemaining: true,
        futureSetting: 7,
      },
    },
  });
  assert.equal(element("source").value, "t3-opencode");
  assert.equal(element("layout").value, "split");
  assert.equal(element("top").value, "monthly");
  assert.equal(element("bottom").value, "weekly");
  assert.equal(element("remaining").checked, true);
  socket.receive("not json");
  socket.receiveEvent({ event: "didReceiveSettings", context: "action-context" });
  socket.receiveEvent({ event: "didReceiveSettings", context: "action-context", payload: { settings: null } });
  socket.receiveEvent({ event: "didReceiveSettings", context: "action-context", payload: { settings: ["bogus"] } });
  socket.receiveEvent({
    event: "didReceiveGlobalSettings",
    context: "action-context",
    payload: { settings: { source: "codex-bar", topWindow: "weekly", bottomWindow: "five-hour" } },
  });
  socket.receiveEvent({
    event: "didReceiveSettings",
    context: "other-action-context",
    payload: { settings: { source: "codex-bar", topWindow: "weekly", bottomWindow: "five-hour" } },
  });
  assert.equal(element("source").value, "t3-opencode");
  assert.equal(element("layout").value, "split");
  assert.equal(element("top").value, "monthly");
  assert.equal(element("bottom").value, "weekly");
  assert.equal(element("remaining").checked, true);
  assert.deepEqual(socket.sent, [], "receiving settings does not echo a save");
  toggle("remaining", false);
  assert.deepEqual(settingsSent(socket), [
    {
      source: "t3-opencode",
      topWindow: "monthly",
      bottomWindow: "weekly",
      overviewLayout: "split",
      futureSetting: 7,
      showRemaining: false,
    },
  ]);
});

test("optionHtml escapes HTML attribute and text characters", async () => {
  const { inspector } = await loadInspector("usage-limit.html", ["source", "mode", "remaining"]);
  assert.equal(
    inspector.optionHtml([["a&b<c>d\"e'f", "Label & <tag> \"quoted\" 'single'"]], "a&b<c>d\"e'f"),
    '<option value="a&amp;b&lt;c&gt;d&quot;e&#39;f" selected>Label &amp; &lt;tag&gt; &quot;quoted&quot; &#39;single&#39;</option>',
  );
  assert.equal(
    inspector.optionHtml([["plain", "Claude & GPT"]], "other"),
    '<option value="plain">Claude &amp; GPT</option>',
  );
});

test("usage limit and usage overview ignore malformed actionInfo JSON without throwing", async () => {
  const limit = await loadInspector("usage-limit.html", ["source", "mode", "remaining"]);
  for (const raw of ["{bad json", "null", "[]", '"text"']) {
    const socket = limit.connectRaw(raw);
    assert.equal(limit.element("source").value, "codex-auto");
    assert.equal(limit.element("mode").value, "auto");
    assert.equal(limit.element("remaining").checked, false);
    socket.receiveEvent({
      event: "didReceiveSettings",
      payload: { settings: { source: "t3-claude", mode: "weekly-fable", showRemaining: true } },
    });
    assert.equal(limit.element("source").value, "codex-auto");
    assert.deepEqual(limit.settingsSent(socket), []);
  }

  const overview = await loadInspector("usage-overview.html", ["source", "layout", "top", "bottom", "remaining"]);
  for (const raw of ["{bad json", "null", "[]", '"text"']) {
    const socket = overview.connectRaw(raw);
    assert.equal(overview.element("source").value, "codex-auto");
    assert.equal(overview.element("layout").value, "bars");
    assert.equal(overview.element("top").value, "five-hour");
    assert.equal(overview.element("bottom").value, "weekly");
    assert.equal(overview.element("remaining").checked, false);
    socket.receiveEvent({
      event: "didReceiveSettings",
      payload: { settings: { source: "t3-opencode", overviewLayout: "split", showRemaining: true } },
    });
    assert.equal(overview.element("source").value, "codex-auto");
    assert.deepEqual(overview.settingsSent(socket), []);
  }
});

test("usage overview normalizes invalid overviewLayout when changing layout or saving after open", async () => {
  const { element, connect, change, toggle, settingsSent } = await loadInspector("usage-overview.html", [
    "source",
    "layout",
    "top",
    "bottom",
    "remaining",
  ]);
  const socket = connect({
    source: "codex-auto",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    overviewLayout: "stacked",
  });
  assert.equal(element("layout").value, "bars");
  assert.deepEqual(settingsSent(socket), []);

  toggle("remaining", true);
  assert.deepEqual(settingsSent(socket).at(-1), {
    source: "codex-auto",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    overviewLayout: "bars",
    showRemaining: true,
  });

  change("layout", "invalid-layout");
  assert.equal(element("layout").value, "bars");
  assert.deepEqual(settingsSent(socket).at(-1), {
    source: "codex-auto",
    topWindow: "five-hour",
    bottomWindow: "weekly",
    overviewLayout: "bars",
    showRemaining: true,
  });
});

test("usage inspector help copy matches split-ring geometry and T3 SSH fallback", async () => {
  const overview = await loadInspector("usage-overview.html", ["source", "layout", "top", "bottom", "remaining"]);
  assert.match(overview.html, /The top bar, left ring or top half shows the first window;/);
  assert.match(overview.html, /the bottom bar, right ring or bottom half shows the second\./);
  assert.doesNotMatch(overview.html, /left half|right half/);
  assert.match(
    overview.html,
    /T3 sources read limits from the local T3 Code app on macOS, falling back to connected remote T3 Code over saved SSH\./,
  );

  const limit = await loadInspector("usage-limit.html", ["source", "mode", "remaining"]);
  assert.match(
    limit.html,
    /T3 sources read limits from the local T3 Code app on macOS, falling back to connected remote T3 Code over saved SSH\./,
  );
});
