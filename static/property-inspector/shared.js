(function () {
  const SOURCE_OPTIONS = [
    ["codex-auto", "Codex · Automatic"],
    ["codex-bar", "Codex · CodexBar"],
    ["codex-app", "Codex · App"],
    ["t3-codex", "T3 · Codex"],
    ["t3-claude", "T3 · Claude"],
    ["t3-opencode", "T3 · OpenCode"],
    ["t3-antigravity", "T3 · Antigravity"],
  ];

  // Stream Deck passes the info argument as a JSON string; accept an object too.
  function platformFromInfo(info) {
    let parsed = info;
    if (typeof info === "string") {
      try {
        parsed = JSON.parse(info);
      } catch {
        parsed = undefined;
      }
    }
    return parsed?.application?.platform === "windows" ? "windows" : "mac";
  }

  function parseJson(data) {
    try {
      return JSON.parse(data);
    } catch {
      return undefined;
    }
  }

  function openSocket({ port, uuid, registerEvent, onOpen, onMessage }) {
    const websocket = new WebSocket(`ws://127.0.0.1:${port}`);
    websocket.addEventListener("open", () => {
      websocket.send(JSON.stringify({ event: registerEvent, uuid }));
      onOpen?.(websocket);
    });
    websocket.addEventListener("message", (message) => onMessage?.(message, websocket));
    return websocket;
  }

  function send(websocket, event, context, payload) {
    if (websocket?.readyState === WebSocket.OPEN) {
      websocket.send(JSON.stringify({ event, context, payload }));
    }
  }

  function availableSources(platform) {
    return platform === "windows"
      ? SOURCE_OPTIONS.filter(([value]) => !value.startsWith("t3-"))
      : SOURCE_OPTIONS;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => {
      switch (character) {
        case "&":
          return "&amp;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        case '"':
          return "&quot;";
        case "'":
          return "&#39;";
        default:
          return character;
      }
    });
  }

  function optionHtml(options, selected) {
    return options
      .map(
        ([value, label]) =>
          `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(label)}</option>`,
      )
      .join("");
  }

  window.StreamDeckInspector = {
    platformFromInfo,
    parseJson,
    openSocket,
    send,
    availableSources,
    optionHtml,
  };
})();
