export const DISCOVERY_RESPONSE_LIMIT_BYTES = 1024 * 1024;

export function responseSizeAllowed(response: Response, maximumBytes = DISCOVERY_RESPONSE_LIMIT_BYTES): boolean {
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

export async function readBoundedJson<T>(
  response: Response,
  maximumBytes = DISCOVERY_RESPONSE_LIMIT_BYTES,
): Promise<T> {
  if (!responseSizeAllowed(response, maximumBytes)) {
    await cancelResponseBody(response);
    throw new Error("Discovery response is too large.");
  }
  const body = response.body;
  if (!body) return JSON.parse("") as T;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximumBytes) throw new Error("Discovery response is too large.");
      chunks.push(next.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, total).toString("utf8")) as T;
}

export function validateDebuggerSocketUrl(value: string, port: number): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Codex debugger WebSocket address is invalid.");
  }
  const octets = url.hostname.split(".");
  const loopback =
    url.hostname === "[::1]" ||
    (octets.length === 4 &&
      octets[0] === "127" &&
      octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255));
  const effectivePort = url.port === "" ? 80 : Number(url.port);
  if (url.protocol !== "ws:" || url.username !== "" || url.password !== "" || !loopback || effectivePort !== port) {
    throw new Error(
      "Codex debugger WebSocket address must be a local ws URL on the discovered port without credentials.",
    );
  }
  return url.href;
}

export async function isDebugPort(port: number, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(750)]),
    });
    try {
      return response.ok && responseSizeAllowed(response);
    } finally {
      await cancelResponseBody(response);
    }
  } catch {
    return false;
  }
}

export async function fetchDiscoveryJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
  });
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new Error(`Codex-Debug-Endpunkt antwortete mit ${response.status}.`);
  }
  return await readBoundedJson<T>(response);
}
