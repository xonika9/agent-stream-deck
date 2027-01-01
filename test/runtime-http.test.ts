import assert from "node:assert/strict";
import test from "node:test";
import {
  type BoundedResponseOptions,
  cancelResponseBody,
  readBoundedResponseBody,
  responseSizeAllowed,
} from "../src/runtime/http.js";

type TrackedStream = {
  stream: ReadableStream<Uint8Array>;
  reads: () => number;
  cancelled: () => boolean;
};

type TrackedStreamOptions = {
  errorAtRead?: number;
  readError?: Error;
  cancelError?: Error;
};

function trackedByteStream(chunks: readonly Uint8Array[], options: TrackedStreamOptions = {}): TrackedStream {
  let index = 0;
  let readCount = 0;
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        readCount += 1;
        if (options.errorAtRead === readCount) {
          controller.error(options.readError ?? new Error("stream read failed"));
          return;
        }
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(chunks[index]!);
        index += 1;
      },
      cancel() {
        wasCancelled = true;
        if (options.cancelError) return Promise.reject(options.cancelError);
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

function trackedTextStream(chunks: readonly string[], options: TrackedStreamOptions = {}): TrackedStream {
  const encoder = new TextEncoder();
  return trackedByteStream(
    chunks.map((chunk) => encoder.encode(chunk)),
    options,
  );
}

function responseWithRawContentLength(value: string | null): Response {
  return {
    headers: {
      get(name: string) {
        return name.toLowerCase() === "content-length" ? value : null;
      },
    },
  } as unknown as Response;
}

test("responseSizeAllowed accepts missing and in-range integer Content-Length values", () => {
  assert.equal(responseSizeAllowed(new Response("hello"), 0), true);
  assert.equal(responseSizeAllowed(new Response(null), 16), true);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "0" } }), 0), true);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "0" } }), 16), true);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "16" } }), 16), true);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "0016" } }), 16), true);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": " 16 " } }), 16), true);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "\t16\t" } }), 16), true);
  assert.equal(
    responseSizeAllowed(
      new Response(null, { headers: { "content-length": "9007199254740991" } }),
      9_007_199_254_740_991,
    ),
    true,
  );
});

test("responseSizeAllowed rejects oversized, malformed, whitespace-padded, and huge Content-Length values", () => {
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "1" } }), 0), false);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "17" } }), 16), false);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": "0017" } }), 16), false);
  assert.equal(responseSizeAllowed(new Response(null, { headers: { "content-length": " 17 " } }), 16), false);

  for (const invalid of [
    "",
    "-1",
    "+10",
    "1.5",
    "1e2",
    "0x10",
    "abc",
    "10, 10",
    "10 bytes",
    "1 0",
    "9007199254740992",
    "99999999999999999999999999999999999999999999999999",
    "9".repeat(400),
  ]) {
    assert.equal(
      responseSizeAllowed(new Response(null, { headers: { "content-length": invalid } }), 16),
      false,
      `Content-Length: ${JSON.stringify(invalid)}`,
    );
  }

  assert.equal(
    responseSizeAllowed(
      new Response(null, { headers: { "content-length": "9007199254740992" } }),
      9_007_199_254_740_991,
    ),
    false,
  );

  // Un-trimmed whitespace values returned directly by a non-normalizing header map must also be rejected.
  for (const raw of [" 10", "10 ", " 10 ", "\t10", "10\n", "   "]) {
    assert.equal(
      responseSizeAllowed(responseWithRawContentLength(raw), 16),
      false,
      `raw value: ${JSON.stringify(raw)}`,
    );
  }
});

test("cancelResponseBody cancels active bodies and swallows null, consumed, locked, and throwing cancel paths", async (context) => {
  const active = trackedTextStream(["pending"]);
  await cancelResponseBody(new Response(active.stream));
  assert.equal(active.reads(), 0);
  assert.equal(active.cancelled(), true);

  await assert.doesNotReject(() => cancelResponseBody(new Response(null)));

  const consumed = new Response("done");
  assert.equal(await consumed.text(), "done");
  await assert.doesNotReject(() => cancelResponseBody(consumed));

  const lockedBody = trackedTextStream(["locked"]);
  const lockedResponse = new Response(lockedBody.stream);
  const reader = lockedResponse.body!.getReader();
  context.after(async () => {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  });
  await assert.doesNotReject(() => cancelResponseBody(lockedResponse));
  assert.equal(lockedBody.cancelled(), false);

  const rejecting = trackedTextStream(["fail-cancel"], { cancelError: new Error("cancel failed") });
  await assert.doesNotReject(() => cancelResponseBody(new Response(rejecting.stream)));
  assert.equal(rejecting.cancelled(), true);

  const syncThrowingResponse = {
    body: {
      cancel() {
        throw new Error("sync cancel failure");
      },
    },
  } as unknown as Response;
  await assert.doesNotReject(() => cancelResponseBody(syncThrowingResponse));
});

test("readBoundedResponseBody returns null for null bodies and reads empty and exact-boundary streams", async () => {
  const options: BoundedResponseOptions = { tooLargeMessage: "Body exceeded limit." };

  assert.equal(await readBoundedResponseBody(new Response(null), 0, options), null);
  assert.equal(await readBoundedResponseBody(new Response(null), 16, options), null);
  assert.equal(await readBoundedResponseBody(new Response(""), 0, options), "");

  const emptyStream = trackedTextStream([]);
  const emptyResponse = new Response(emptyStream.stream);
  assert.equal(await readBoundedResponseBody(emptyResponse, 0, options), "");
  assert.equal(emptyStream.cancelled(), false);
  assert.equal(emptyResponse.body!.locked, false);

  const exact = trackedTextStream(["abc", "def", "ghij"]);
  const exactResponse = new Response(exact.stream, { headers: { "content-length": "10" } });
  assert.equal(await readBoundedResponseBody(exactResponse, 10, options), "abcdefghij");
  assert.equal(exact.reads(), 4);
  assert.equal(exact.cancelled(), false);
  assert.equal(exactResponse.body!.locked, false);
});

test("readBoundedResponseBody decodes multi-byte UTF-8 sequences split across chunks and caps by byte length", async () => {
  const options: BoundedResponseOptions = { tooLargeMessage: "UTF-8 payload too large." };
  // "é" (c3 a9) + "€" (e2 82 ac) + "🚀" (f0 9f 9a 80) = 9 UTF-8 bytes, 4 UTF-16 code units.
  const splitChunks = [
    new Uint8Array([0xc3]),
    new Uint8Array([0xa9, 0xe2]),
    new Uint8Array([0x82]),
    new Uint8Array([0xac, 0xf0, 0x9f]),
    new Uint8Array([0x9a]),
    new Uint8Array([0x80]),
  ];

  const exact = trackedByteStream(splitChunks);
  assert.equal(await readBoundedResponseBody(new Response(exact.stream), 9, options), "é€🚀");
  assert.equal(exact.cancelled(), false);

  const over = trackedByteStream(splitChunks);
  await assert.rejects(() => readBoundedResponseBody(new Response(over.stream), 8, options), {
    message: "UTF-8 payload too large.",
  });
  assert.equal(over.reads(), 6);
  assert.equal(over.cancelled(), true);
});

test("readBoundedResponseBody rejects oversized or invalid Content-Length before reading the stream", async () => {
  const options: BoundedResponseOptions = { tooLargeMessage: "Declared length rejected." };

  for (const contentLength of ["11", "-1", "1.5", "abc", "10, 10", "9007199254740992"]) {
    const body = trackedTextStream(["ok"]);
    const response = new Response(body.stream, { headers: { "content-length": contentLength } });
    await assert.rejects(
      () => readBoundedResponseBody(response, 10, options),
      { message: "Declared length rejected." },
      contentLength,
    );
    assert.equal(body.reads(), 0, `must not pull stream for Content-Length: ${contentLength}`);
    assert.equal(body.cancelled(), true, `must cancel stream for Content-Length: ${contentLength}`);
  }

  // Oversized Content-Length still rejects even when body is null.
  await assert.rejects(
    () => readBoundedResponseBody(new Response(null, { headers: { "content-length": "11" } }), 10, options),
    { message: "Declared length rejected." },
  );
});

test("readBoundedResponseBody honors checkContentLength: false while still bounding streamed bytes", async () => {
  const options: BoundedResponseOptions = {
    checkContentLength: false,
    tooLargeMessage: "Streamed bytes exceeded limit.",
  };

  for (const contentLength of ["999999", "-1", "not-a-number"]) {
    const small = trackedTextStream(["hello"]);
    const response = new Response(small.stream, { headers: { "content-length": contentLength } });
    assert.equal(await readBoundedResponseBody(response, 5, options), "hello");
    assert.equal(small.cancelled(), false);
  }

  const nullBody = new Response(null, { headers: { "content-length": "999999" } });
  assert.equal(await readBoundedResponseBody(nullBody, 5, options), null);

  const oversized = trackedTextStream(["1234", "56", "never-read"]);
  const oversizedResponse = new Response(oversized.stream, { headers: { "content-length": "999999" } });
  await assert.rejects(() => readBoundedResponseBody(oversizedResponse, 5, options), {
    message: "Streamed bytes exceeded limit.",
  });
  assert.equal(oversized.reads(), 2);
  assert.equal(oversized.cancelled(), true);
  assert.equal(oversizedResponse.body!.locked, false);
});

test("readBoundedResponseBody cancels chunked streams early at maximumBytes + 1 without buffering remaining chunks", async () => {
  const options: BoundedResponseOptions = { tooLargeMessage: "Payload too big." };

  // Chunks of 4 + 4 + 3 = 11 bytes (> 10); the 4th chunk must never be pulled.
  const body = trackedTextStream(["1234", "5678", "901", "should-not-be-read"]);
  const response = new Response(body.stream);
  await assert.rejects(() => readBoundedResponseBody(response, 10, options), {
    message: "Payload too big.",
  });
  assert.equal(body.reads(), 3);
  assert.equal(body.cancelled(), true);
  assert.equal(response.body!.locked, false);

  // Understated Content-Length cannot bypass the streamed byte cap.
  const lying = trackedTextStream(["12345", "678901", "never-read"]);
  const lyingResponse = new Response(lying.stream, { headers: { "content-length": "2" } });
  await assert.rejects(() => readBoundedResponseBody(lyingResponse, 10, options), {
    message: "Payload too big.",
  });
  assert.equal(lying.reads(), 2);
  assert.equal(lying.cancelled(), true);
  assert.equal(lyingResponse.body!.locked, false);
});

test("readBoundedResponseBody rethrows stream errors, releases lock, and swallows secondary cancel failures", async () => {
  const options: BoundedResponseOptions = { tooLargeMessage: "Too large." };

  const abortError = new DOMException("The operation was aborted.", "AbortError");
  const aborted = trackedTextStream(["part1", "part2"], { errorAtRead: 2, readError: abortError });
  const abortedResponse = new Response(aborted.stream);
  await assert.rejects(
    () => readBoundedResponseBody(abortedResponse, 100, options),
    (error: unknown) => {
      assert.equal(error, abortError);
      return true;
    },
  );
  assert.equal(aborted.reads(), 2);
  assert.equal(abortedResponse.body!.locked, false);

  const oversizedWithFailingCancel = trackedTextStream(["123456", "never"], {
    cancelError: new Error("secondary cancel failure"),
  });
  const oversizedResponse = new Response(oversizedWithFailingCancel.stream);
  await assert.rejects(() => readBoundedResponseBody(oversizedResponse, 5, options), {
    message: "Too large.",
  });
  assert.equal(oversizedWithFailingCancel.reads(), 1);
  assert.equal(oversizedWithFailingCancel.cancelled(), true);
  assert.equal(oversizedResponse.body!.locked, false);

  const readError = new Error("socket reset");
  let readerCancelled = false;
  let readerReleased = false;
  const customReaderResponse = {
    headers: new Headers(),
    body: {
      getReader() {
        return {
          read() {
            return Promise.reject(readError);
          },
          cancel() {
            readerCancelled = true;
            return Promise.reject(new Error("cancel after error"));
          },
          releaseLock() {
            readerReleased = true;
          },
        };
      },
    },
  } as unknown as Response;
  await assert.rejects(
    () => readBoundedResponseBody(customReaderResponse, 100, options),
    (error: unknown) => {
      assert.equal(error, readError);
      return true;
    },
  );
  assert.equal(readerCancelled, true);
  assert.equal(readerReleased, true);
});
