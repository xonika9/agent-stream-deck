export type BoundedResponseOptions = {
  /** Reject a declared Content-Length above the limit before reading any body bytes. Defaults to true. */
  checkContentLength?: boolean;
  /** Message used for the Error thrown when the body exceeds the byte limit. */
  tooLargeMessage: string;
};

export function responseSizeAllowed(response: Response, maximumBytes: number): boolean {
  const length = response.headers.get("content-length");
  return length === null || (/^\d+$/u.test(length) && Number(length) <= maximumBytes);
}

export async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    /* The body may already be closed or locked by a previous reader. */
  }
}

export async function readBoundedResponseBody(
  response: Response,
  maximumBytes: number,
  options: BoundedResponseOptions,
): Promise<string | null> {
  if (options.checkContentLength !== false && !responseSizeAllowed(response, maximumBytes)) {
    await cancelResponseBody(response);
    throw new Error(options.tooLargeMessage);
  }
  const body = response.body;
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximumBytes) throw new Error(options.tooLargeMessage);
      chunks.push(next.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}
