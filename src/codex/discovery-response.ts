import {
  cancelResponseBody,
  readBoundedResponseBody,
  responseSizeAllowed as responseSizeWithinLimit,
} from "../runtime/http.js";

export const DISCOVERY_RESPONSE_LIMIT_BYTES = 1024 * 1024;

export { cancelResponseBody };

export function responseSizeAllowed(response: Response, maximumBytes = DISCOVERY_RESPONSE_LIMIT_BYTES): boolean {
  return responseSizeWithinLimit(response, maximumBytes);
}

export async function readBoundedJson<T>(
  response: Response,
  maximumBytes = DISCOVERY_RESPONSE_LIMIT_BYTES,
): Promise<T> {
  const body = await readBoundedResponseBody(response, maximumBytes, {
    tooLargeMessage: "Discovery response is too large.",
  });
  if (body === null) return JSON.parse("") as T;
  return JSON.parse(body) as T;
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
