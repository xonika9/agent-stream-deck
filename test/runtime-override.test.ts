import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import {
  applyRuntimeOverride,
  buildRuntimeOverrideExpression,
  buildRuntimeVerificationExpression,
  verifyMicroRuntime,
} from "#codex";

type FixtureServer = {
  port: number;
  connectedPaths: string[];
  close: () => Promise<void>;
};

async function startCdpFixture(
  context: TestContext,
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  onEvaluate?: (expression: string) => unknown,
): Promise<FixtureServer> {
  const server = createServer(handler);
  const sockets = new WebSocketServer({ server });
  const connectedPaths: string[] = [];

  sockets.on("connection", (socket, request) => {
    connectedPaths.push(request.url ?? "");
    socket.on("message", (raw) => {
      if (!onEvaluate) return;
      const message = JSON.parse(String(raw)) as { id: number; params: { expression: string } };
      const value = onEvaluate(message.params.expression);
      socket.send(JSON.stringify({ id: message.id, result: { result: { value } } }));
    });
  });

  const close = async () => {
    for (const socket of sockets.clients) socket.terminate();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  context.after(close);

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    connectedPaths,
    close,
  };
}

for (const payload of [
  { name: "object", body: { targets: [] } },
  { name: "null", body: null },
  { name: "string", body: "not-an-array" },
] as const) {
  test(`runtime override rejects non-array /json/list JSON (${payload.name}) cleanly`, async (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
    let requests = 0;
    const fixture = await startCdpFixture(context, (_request, response) => {
      requests++;
      context.mock.timers.tick(2_000);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(payload.body));
    });

    await assert.rejects(applyRuntimeOverride(fixture.port, 2_000), /Timed out waiting for the Codex renderer\./);
    assert.equal(requests, 1);
    assert.deepEqual(fixture.connectedPaths, []);
  });
}

test("runtime override skips non-loopback and wrong-port candidates for a valid loopback target", async (context) => {
  const decoy = await startCdpFixture(context, (_request, response) => {
    response.statusCode = 404;
    response.end();
  });

  const fixture = await startCdpFixture(
    context,
    (_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify([
          null,
          { type: "page", url: "app://-/index.html", webSocketDebuggerUrl: 123 },
          {
            type: "page",
            url: "app://-/index.html",
            webSocketDebuggerUrl: `ws://example.com:${fixture.port}/non-loopback`,
          },
          {
            type: "page",
            url: "app://-/index.html",
            webSocketDebuggerUrl: `ws://127.0.0.1:${decoy.port}/wrong-port`,
          },
          {
            type: "page",
            url: "app://-/index.html",
            webSocketDebuggerUrl: `ws://user:pass@127.0.0.1:${fixture.port}/credentials`,
          },
          {
            type: "page",
            url: "app://-/index.html",
            webSocketDebuggerUrl: `http://127.0.0.1:${fixture.port}/wrong-scheme`,
          },
          {
            type: "page",
            url: "app://-/index.html?initialRoute=%2Fsettings",
            webSocketDebuggerUrl: `ws://127.0.0.1:${fixture.port}/valid`,
          },
        ]),
      );
    },
    (expression) =>
      expression === buildRuntimeOverrideExpression() ? { ready: true } : { slots: [{}, {}, {}, {}, {}, {}] },
  );

  const result = await applyRuntimeOverride(fixture.port, 2_000);
  assert.deepEqual(result, { ready: true, slotsReady: true, slotCount: 6 });
  assert.deepEqual(fixture.connectedPaths, ["/valid"]);
  assert.deepEqual(decoy.connectedPaths, []);
});

test("verifyMicroRuntime skips invalid first candidates and verifies against the valid loopback target", async (context) => {
  const decoy = await startCdpFixture(context, (_request, response) => {
    response.statusCode = 404;
    response.end();
  });

  const fixture = await startCdpFixture(
    context,
    (_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify([
          {
            type: "page",
            url: "app://-/index.html",
            webSocketDebuggerUrl: `ws://127.0.0.1:${decoy.port}/wrong-port`,
          },
          {
            type: "page",
            url: "app://-/index.html?initialRoute=%2Fsettings",
            webSocketDebuggerUrl: `ws://127.0.0.1:${fixture.port}/verify`,
          },
        ]),
      );
    },
    (expression) => {
      assert.equal(expression, buildRuntimeVerificationExpression());
      return { ready: true, menuEnabled: true, nativeEventBus: true };
    },
  );

  const result = await verifyMicroRuntime(fixture.port, 2_000);
  assert.deepEqual(result, { ready: true, menuEnabled: true, nativeEventBus: true });
  assert.deepEqual(fixture.connectedPaths, ["/verify"]);
  assert.deepEqual(decoy.connectedPaths, []);
});

test("runtime override fails cleanly without connecting when all candidates have invalid WebSocket URLs", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const decoy = await startCdpFixture(context, (_request, response) => {
    response.statusCode = 404;
    response.end();
  });

  let requests = 0;
  const fixture = await startCdpFixture(context, (_request, response) => {
    requests++;
    context.mock.timers.tick(2_000);
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify([
        {
          type: "page",
          url: "app://-/index.html",
          webSocketDebuggerUrl: `ws://example.com:${fixture.port}/non-loopback`,
        },
        {
          type: "page",
          url: "app://-/index.html",
          webSocketDebuggerUrl: `ws://127.0.0.1:${decoy.port}/wrong-port`,
        },
        {
          type: "page",
          url: "app://-/index.html",
          webSocketDebuggerUrl: `ws://user:pass@127.0.0.1:${fixture.port}/credentials`,
        },
      ]),
    );
  });

  await assert.rejects(applyRuntimeOverride(fixture.port, 2_000), /Timed out waiting for the Codex renderer\./);
  assert.equal(requests, 1);
  assert.deepEqual(fixture.connectedPaths, []);
  assert.deepEqual(decoy.connectedPaths, []);
});

test("runtime override rejects redirects from /json/list cleanly", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  let redirectTargetHits = 0;
  const redirectTarget = await startCdpFixture(context, (_request, response) => {
    redirectTargetHits++;
    response.setHeader("Content-Type", "application/json");
    response.end("[]");
  });

  let requests = 0;
  const fixture = await startCdpFixture(context, (_request, response) => {
    requests++;
    context.mock.timers.tick(2_000);
    response.statusCode = 302;
    response.setHeader("Location", `http://127.0.0.1:${redirectTarget.port}/json/list`);
    response.end();
  });

  await assert.rejects(applyRuntimeOverride(fixture.port, 2_000), /Timed out waiting for the Codex renderer\./);
  assert.equal(requests, 1);
  assert.equal(redirectTargetHits, 0);
  assert.deepEqual(fixture.connectedPaths, []);
  assert.deepEqual(redirectTarget.connectedPaths, []);
});
