import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import test, { type TestContext } from "node:test";
import {
  fetchDiscoveryJson,
  isDebugPort,
  readBoundedJson,
  responseSizeAllowed,
  validateDebuggerSocketUrl,
} from "#codex";

type TrackedBody = {
  stream: ReadableStream<Uint8Array>;
  reads: () => number;
  cancelled: () => boolean;
};

function trackedBody(chunks: readonly string[]): TrackedBody {
  const encoder = new TextEncoder();
  let index = 0;
  let readCount = 0;
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        readCount += 1;
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(chunks[index]!));
        index += 1;
      },
      cancel() {
        wasCancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    reads: () => readCount,
    cancelled: () => wasCancelled,
  };
}

async function startLoopbackServer(
  context: TestContext,
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ port: number; url: (path: string) => string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  context.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    url: (path: string) => `http://127.0.0.1:${address.port}${path}`,
  };
}

async function startDroppingLoopbackServer(context: TestContext): Promise<number> {
  const server = createTcpServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  context.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as AddressInfo).port;
}

test("validateDebuggerSocketUrl accepts loopback IPv4 and IPv6 ws URLs on the matching port", () => {
  assert.equal(
    validateDebuggerSocketUrl("ws://127.0.0.1:9222/devtools/page/1", 9222),
    "ws://127.0.0.1:9222/devtools/page/1",
  );
  assert.equal(validateDebuggerSocketUrl("ws://127.0.0.2:9222/main", 9222), "ws://127.0.0.2:9222/main");
  assert.equal(
    validateDebuggerSocketUrl("ws://[::1]:9222/devtools/browser/abc", 9222),
    "ws://[::1]:9222/devtools/browser/abc",
  );
  assert.equal(validateDebuggerSocketUrl("ws://[0:0:0:0:0:0:0:1]:9222/main", 9222), "ws://[::1]:9222/main");
  assert.equal(validateDebuggerSocketUrl("ws://127.1:9222/main", 9222), "ws://127.0.0.1:9222/main");
  assert.equal(validateDebuggerSocketUrl("ws://127.0.0.1:9222", 9222), "ws://127.0.0.1:9222/");
});

test("validateDebuggerSocketUrl applies default port 80 only when expected port is 80", () => {
  assert.equal(validateDebuggerSocketUrl("ws://127.0.0.1/main", 80), "ws://127.0.0.1/main");
  assert.equal(validateDebuggerSocketUrl("ws://127.0.0.1:80/main", 80), "ws://127.0.0.1/main");
  assert.equal(validateDebuggerSocketUrl("ws://[::1]/main", 80), "ws://[::1]/main");

  for (const [value, expectedPort] of [
    ["ws://127.0.0.1/main", 9222],
    ["ws://127.0.0.1:80/main", 9222],
    ["ws://127.0.0.1:9222/main", 80],
    ["ws://127.0.0.1:9223/main", 9222],
    ["ws://[::1]:9223/main", 9222],
    ["ws://127.0.0.1:9222/main", 0],
    ["ws://127.0.0.1:9222/main", -1],
  ] as const) {
    assert.throws(
      () => validateDebuggerSocketUrl(value, expectedPort),
      /must be a local ws URL on the discovered port without credentials/,
      `${value} with port ${expectedPort}`,
    );
  }
});

test("validateDebuggerSocketUrl rejects localhost, non-loopback hosts, non-ws schemes, and credentials", () => {
  const rejected = [
    // Hostname `localhost` is rejected because only literal loopback IPs are allowed.
    "ws://localhost:9222/main",
    // Non-loopback hosts and deceptive prefixes.
    "ws://0.0.0.0:9222/main",
    "ws://127.0.0.1.evil.test:9222/main",
    "ws://128.0.0.1:9222/main",
    "ws://192.168.1.10:9222/main",
    "ws://8.8.8.8:9222/main",
    "ws://example.com:9222/main",
    "ws://[::]:9222/main",
    "ws://[::ffff:127.0.0.1]:9222/main",
    // Non-ws schemes.
    "wss://127.0.0.1:9222/main",
    "http://127.0.0.1:9222/main",
    "https://127.0.0.1:9222/main",
    "file:///tmp/socket",
    "javascript:alert(1)",
    // Embedded credentials.
    "ws://user:pass@127.0.0.1:9222/main",
    "ws://user@127.0.0.1:9222/main",
    "ws://:pass@127.0.0.1:9222/main",
  ];

  for (const value of rejected) {
    assert.throws(
      () => validateDebuggerSocketUrl(value, 9222),
      /must be a local ws URL on the discovered port without credentials/,
      value,
    );
  }
});

test("validateDebuggerSocketUrl rejects empty, unparseable, and out-of-range URLs", () => {
  const invalid = ["", "not a url", "ws://127.256.0.1:9222/main", "ws://127.0.0.1:99999/main"];
  for (const value of invalid) {
    assert.throws(() => validateDebuggerSocketUrl(value, 9222), /address is invalid/, value);
  }
});

test("responseSizeAllowed enforces the default 1 MiB limit and rejects malformed Content-Length", () => {
  assert.equal(responseSizeAllowed(new Response("{}")), true);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "0" } })), true);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "1048576" } })), true);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "1048577" } })), false);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "-1" } })), false);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "abc" } })), false);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "10, 10" } })), false);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "17" } }), 16), false);
});

test("readBoundedJson parses valid JSON up to the exact UTF-8 byte cap", async () => {
  const exact = JSON.stringify({ ok: true });
  assert.deepEqual(await readBoundedJson(new Response(exact), Buffer.byteLength(exact)), { ok: true });

  const multibyte = JSON.stringify({ v: "é" }); // 10 UTF-8 bytes, 9 UTF-16 code units
  assert.equal(multibyte.length, 9);
  assert.equal(Buffer.byteLength(multibyte), 10);
  assert.deepEqual(await readBoundedJson(new Response(multibyte), 10), { v: "é" });

  const body = trackedBody([multibyte]);
  await assert.rejects(() => readBoundedJson(new Response(body.stream), 9), /Discovery response is too large\./);
  assert.equal(body.cancelled(), true);

  const defaultSized = JSON.stringify({ pad: "a".repeat(1_048_576 - 10) });
  assert.equal(Buffer.byteLength(defaultSized), 1_048_576);
  const parsed = await readBoundedJson<{ pad: string }>(new Response(defaultSized));
  assert.equal(parsed.pad.length, 1_048_576 - 10);
});

test("readBoundedJson rejects null, empty, and invalid JSON bodies", async () => {
  await assert.rejects(() => readBoundedJson(new Response(null)), SyntaxError);
  await assert.rejects(() => readBoundedJson(new Response("")), SyntaxError);
  await assert.rejects(() => readBoundedJson(new Response("{invalid")), SyntaxError);
});

test("readBoundedJson rejects oversized or invalid Content-Length before reading the stream", async () => {
  for (const contentLength of ["1048577", "-1", "not-a-number", "10, 10"]) {
    const body = trackedBody(['{"ok":true}']);
    const response = new Response(body.stream, { headers: { "content-length": contentLength } });
    await assert.rejects(() => readBoundedJson(response), /Discovery response is too large\./, contentLength);
    assert.equal(body.reads(), 0, `must not read body for Content-Length: ${contentLength}`);
    assert.equal(body.cancelled(), true, `must cancel body for Content-Length: ${contentLength}`);
  }
});

test("readBoundedJson cancels streamed bodies once bytes exceed the limit", async () => {
  const body = trackedBody(['{"a":"', "123456", '","more":', '"should-not-be-read"}']);
  const response = new Response(body.stream);
  await assert.rejects(() => readBoundedJson(response, 10), /Discovery response is too large\./);
  assert.equal(body.reads(), 2);
  assert.equal(body.cancelled(), true);

  const lying = trackedBody(['{"a":"', "1234567890", '"}']);
  const lyingResponse = new Response(lying.stream, { headers: { "content-length": "2" } });
  await assert.rejects(() => readBoundedJson(lyingResponse, 10), /Discovery response is too large\./);
  assert.equal(lying.cancelled(), true);
});

test("fetchDiscoveryJson reads valid JSON, rejects non-OK, redirects, oversized bodies, invalid JSON, and aborts", async (context) => {
  const server = await startLoopbackServer(context, (request, response) => {
    if (request.url === "/json/list") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify([{ type: "page", url: "app://main" }]));
      return;
    }
    if (request.url === "/error") {
      response.writeHead(503, { "content-type": "text/plain" });
      response.end("unavailable");
      return;
    }
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/json/list" });
      response.end();
      return;
    }
    if (request.url === "/invalid") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{bad");
      return;
    }
    if (request.url === "/large") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(`{"pad":"${"x".repeat(1_048_576)}"}`);
      return;
    }
    response.writeHead(404);
    response.end();
  });

  const controller = new AbortController();
  assert.deepEqual(await fetchDiscoveryJson(server.url("/json/list"), controller.signal), [
    { type: "page", url: "app://main" },
  ]);
  await assert.rejects(
    () => fetchDiscoveryJson(server.url("/error"), controller.signal),
    /Codex-Debug-Endpunkt antwortete mit 503\./,
  );
  await assert.rejects(() => fetchDiscoveryJson(server.url("/redirect"), controller.signal));
  await assert.rejects(() => fetchDiscoveryJson(server.url("/invalid"), controller.signal), SyntaxError);
  await assert.rejects(
    () => fetchDiscoveryJson(server.url("/large"), controller.signal),
    /Discovery response is too large\./,
  );
  await assert.rejects(() => fetchDiscoveryJson(server.url("/json/list"), AbortSignal.abort()));
});

test("fetchDiscoveryJson cancels the response body on non-OK status", async (context) => {
  const body = trackedBody(["error body"]);
  context.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.redirect, "error");
    return new Response(body.stream, { status: 500 });
  });
  await assert.rejects(
    () => fetchDiscoveryJson("http://127.0.0.1:9222/json/list", new AbortController().signal),
    /Codex-Debug-Endpunkt antwortete mit 500\./,
  );
  assert.equal(body.cancelled(), true);
});

test("isDebugPort accepts healthy loopback /json/version responses and cancels bodies across outcomes", async (context) => {
  const calls: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
  const bodies: TrackedBody[] = [];
  const queue: Array<{ status: number; headers?: Record<string, string>; payload: string }> = [
    { status: 200, headers: { "content-length": "2" }, payload: "{}" },
    { status: 404, headers: { "content-length": "9" }, payload: "not found" },
    { status: 200, headers: { "content-length": "1048577" }, payload: "{}" },
    { status: 200, headers: { "content-length": "invalid" }, payload: "{}" },
    // Current behavior: isDebugPort only checks response.ok && responseSizeAllowed(response), without parsing JSON.
    { status: 200, headers: { "content-length": "8" }, payload: "not-json" },
  ];

  context.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const next = queue.shift();
    if (!next) throw new Error("network unreachable");
    calls.push({ url: String(input), redirect: init?.redirect });
    const body = trackedBody([next.payload]);
    bodies.push(body);
    return new Response(body.stream, { status: next.status, headers: next.headers });
  });

  const signal = new AbortController().signal;
  assert.equal(await isDebugPort(9222, signal), true);
  assert.equal(await isDebugPort(9222, signal), false);
  assert.equal(await isDebugPort(9222, signal), false);
  assert.equal(await isDebugPort(9222, signal), false);
  assert.equal(await isDebugPort(9222, signal), true);
  assert.equal(await isDebugPort(9222, signal), false);

  assert.equal(calls.length, 5);
  for (const call of calls) {
    assert.equal(call.url, "http://127.0.0.1:9222/json/version");
    assert.equal(call.redirect, "error");
  }
  assert.equal(bodies.length, 5);
  for (const body of bodies) {
    assert.equal(body.reads(), 0);
    assert.equal(body.cancelled(), true);
  }
});

test("isDebugPort handles real loopback server responses, redirects, dropped connections, and aborts", async (context) => {
  let mode: "ok" | "error" | "redirect" = "ok";
  let redirectTargetHits = 0;
  const server = await startLoopbackServer(context, (request, response) => {
    if (request.url === "/other") {
      redirectTargetHits += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ Browser: "Chrome/130.0.0.0" }));
      return;
    }
    if (request.url !== "/json/version") {
      response.writeHead(404);
      response.end();
      return;
    }
    if (mode === "ok") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ Browser: "Chrome/130.0.0.0" }));
      return;
    }
    if (mode === "error") {
      response.writeHead(500);
      response.end("fail");
      return;
    }
    response.writeHead(302, { location: "/other" });
    response.end();
  });

  const signal = new AbortController().signal;
  assert.equal(await isDebugPort(server.port, signal), true);

  mode = "error";
  assert.equal(await isDebugPort(server.port, signal), false);

  mode = "redirect";
  assert.equal(await isDebugPort(server.port, signal), false);
  assert.equal(redirectTargetHits, 0);

  mode = "ok";
  assert.equal(await isDebugPort(server.port, AbortSignal.abort()), false);

  const droppingPort = await startDroppingLoopbackServer(context);
  assert.equal(await isDebugPort(droppingPort, signal), false);
});
