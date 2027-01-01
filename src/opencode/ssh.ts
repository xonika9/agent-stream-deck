import { execFile, spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, connect } from "node:net";
import type { OpenCodeProcess } from "./contracts.js";
import { boundedString } from "./validation.js";

export const REMOTE_DISCOVERY_SCRIPT = String.raw`set -eu
cli=$(command -v opencode 2>/dev/null || true)
[ -n "$cli" ] || exit 0
status=$("$cli" service status 2>/dev/null || true)
[ "$status" != stopped ] || exit 0
printf 'OPENCODE_SERVICE_STATUS=%s\n' "$status"
platform=$(uname -s 2>/dev/null || true)
for file in "${"$"}{XDG_STATE_HOME:-$HOME/.local/state}"/opencode/service*.json; do
  [ -f "$file" ] || continue
  [ ! -L "$file" ] || continue
  size=$(wc -c < "$file" | tr -d ' ')
  [ "$size" -le 65536 ] || continue
  case "$platform" in
    Darwin*) uid=$(stat -f %u "$file" 2>/dev/null || true); mode=$(stat -f %Lp "$file" 2>/dev/null || true) ;;
    *) uid=$(stat -c %u "$file" 2>/dev/null || true); mode=$(stat -c %a "$file" 2>/dev/null || true) ;;
  esac
  [ "$uid" = "$(id -u)" ] || continue
  case "$mode" in 400|600) ;; *) continue ;; esac
  printf 'OPENCODE_REGISTRATION_BEGIN\n'
  cat "$file"
  printf '\nOPENCODE_REGISTRATION_END\n'
done
printf 'OPENCODE_PAIR_BEGIN\n'
"$cli" pair 2>/dev/null || true
printf '\nOPENCODE_PAIR_END\nOPENCODE_PAIR_STATUS_BEGIN\n'
identity=$("$cli" api GET /api/info 2>/dev/null || true)
case "$identity" in
  *'"version"'*'"pid"'*) ;;
  *) identity=$("$cli" api GET /api/status 2>/dev/null || true) ;;
esac
printf '%s' "$identity"
printf '\nOPENCODE_PAIR_STATUS_END\n'
`;

export function parseSshTarget(input: string): { host: string; args: string[] } {
  if (!boundedString(input, 2048) || /[\r\n\0]/u.test(input)) throw new Error("ssh-target");
  const tokens = tokenize(input);
  if (tokens[0] === "ssh") tokens.shift();
  const args: string[] = [];
  const options = new Set([
    "hostname",
    "user",
    "port",
    "identityfile",
    "identityagent",
    "identitiesonly",
    "proxyjump",
    "proxycommand",
    "connecttimeout",
    "addressfamily",
  ]);
  while (tokens[0]?.startsWith("-")) {
    const token = tokens.shift()!;
    if (["-4", "-6", "-C", "-a"].includes(token)) {
      args.push(token);
      continue;
    }
    const flag = token.slice(0, 2);
    if (!["-p", "-l", "-i", "-F", "-J", "-o"].includes(flag)) throw new Error("ssh-option");
    const value = token.length > 2 ? token.slice(2) : tokens.shift();
    if (!value || value.startsWith("-") || value.length > 1024) throw new Error("ssh-option");
    if (flag === "-p" && (!/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > 65535))
      throw new Error("ssh-port");
    if (flag === "-o" && !options.has((value.split(/[=\s]/u)[0] ?? "").toLowerCase())) throw new Error("ssh-option");
    args.push(flag, value);
  }
  const host = tokens[0];
  if (tokens.length !== 1 || !host || !/^[A-Za-z0-9_@.:[\]%-]{1,512}$/u.test(host) || host.startsWith("-"))
    throw new Error("ssh-host");
  if (host.includes("@") && host.slice(0, host.lastIndexOf("@")).includes(":")) throw new Error("ssh-host");
  if (args.length > 32) throw new Error("ssh-args");
  return { host, args };
}

export function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let word = "";
  let quote = "";
  let started = false;
  for (let index = 0; index < input.length; index++) {
    const character = input[index]!;
    if (character === "\\" && quote !== "'" && index + 1 < input.length && /[\s\\"']/u.test(input[index + 1]!)) {
      word += input[++index];
      started = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = "";
      else word += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      started = true;
      continue;
    }
    if (/\s/u.test(character)) {
      if (started) tokens.push(word);
      word = "";
      started = false;
      continue;
    }
    word += character;
    started = true;
  }
  if (quote) throw new Error("ssh-quote");
  if (started) tokens.push(word);
  return tokens;
}

export function sshCommonArgs(userArgs: string[]): string[] {
  return [
    "-T",
    ...userArgs,
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=5",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=2",
    "-o",
    "RemoteCommand=none",
    "-o",
    "RequestTTY=no",
    "-o",
    "PermitLocalCommand=no",
  ];
}

export const TUNNEL_FORWARD_PLACEHOLDER = "\0forward\0";
const ORPHAN_FORWARD = /^127\.0\.0\.1:([1-9]\d{0,4}):(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/u;
const MAX_PID = 2_147_483_647;

function validPort(value: string): boolean {
  return Number(value) <= 65535;
}

export function sshTunnelArgs(common: string[], forward: string, host: string): string[] {
  return [
    ...common,
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-L",
    forward,
    "-N",
    host,
  ];
}

export function findOrphanedTunnels(psOutput: string, templates: string[], uid: number): number[] {
  const parts = templates.flatMap((template) => {
    const index = template.indexOf(TUNNEL_FORWARD_PLACEHOLDER);
    if (index < 0) return [];
    const before = template.slice(0, index);
    const after = template.slice(index + TUNNEL_FORWARD_PLACEHOLDER.length);
    // ps escapes control characters, so such a command line can never match verbatim.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: detecting control characters is the intent.
    return /[\u0000-\u001f\u007f]/u.test(before + after) ? [] : [[before, after]];
  });
  const pids: number[] = [];
  for (const line of psOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s(.+)$/u.exec(line);
    if (!match || Number(match[2]) !== 1 || Number(match[3]) !== uid) continue;
    const pid = Number(match[1]);
    if (pid < 2 || pid > MAX_PID || pid === process.pid) continue;
    const command = match[4]!.trimEnd();
    for (const [before, after] of parts) {
      if (!command.startsWith(before!) || !command.endsWith(after!)) continue;
      const forward = command.slice(before!.length, command.length - after!.length);
      const ports = ORPHAN_FORWARD.exec(forward);
      if (ports && validPort(ports[1]!) && validPort(ports[2]!)) {
        pids.push(pid);
        break;
      }
    }
  }
  return pids;
}

export async function reapOrphanedTunnels(templates: string[]): Promise<void> {
  if (process.platform !== "darwin" || typeof process.getuid !== "function" || templates.length === 0) return;
  const uid = process.getuid();
  const output = await new Promise<string>((resolve, reject) => {
    execFile(
      "/bin/ps",
      ["-ww", "-axo", "pid=,ppid=,uid=,command="],
      {
        timeout: 2_000,
        maxBuffer: 4 * 1024 * 1024,
        // A UTF-8 locale keeps non-ASCII arguments verbatim; the C locale prints them as M-escapes.
        env: { PATH: "/usr/bin:/bin", LC_ALL: "en_US.UTF-8" },
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
  for (const pid of findOrphanedTunnels(output, templates, uid)) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  }
}

export function minimalSshEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    LANG: process.env.LANG ?? "C",
    LC_ALL: "C",
  };
}

export async function readProcessOutput(source: OpenCodeProcess["stdout"], maximum: number): Promise<string> {
  if (typeof source === "string") {
    if (Buffer.byteLength(source) > maximum) throw new Error("process-output");
    return source;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of source) {
    const buffer = Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maximum) throw new Error("process-output");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export async function drainProcessOutput(source: OpenCodeProcess["stdout"]): Promise<void> {
  if (typeof source === "string") return;
  try {
    for await (const chunk of source) void chunk;
  } catch {}
}

export async function spawnProcess(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; detached: boolean },
): Promise<OpenCodeProcess> {
  const child = nodeSpawn(command, args, {
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    env: options.env,
    detached: options.detached,
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  // Writing stdin after an early SSH exit emits an asynchronous EPIPE on the stream.
  child.stdin.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    const onSpawn = () => {
      child.off("error", onError);
      // Keep a permanent sink so post-spawn process errors (e.g. kill failures) cannot crash the plugin.
      child.on("error", () => {});
      resolve();
    };
    const onError = (error: Error) => {
      child.off("spawn", onSpawn);
      reject(error);
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
  const write = (data: string | Uint8Array) => {
    if (child.stdin.destroyed || !child.stdin.writable) return;
    try {
      child.stdin.write(data, () => {});
    } catch {}
  };
  const end = () => {
    if (child.stdin.destroyed || !child.stdin.writable) return;
    try {
      child.stdin.end(() => {});
    } catch {}
  };
  return {
    pid: child.pid!,
    stdout: child.stdout,
    stderr: child.stderr,
    exited: new Promise((resolve) => child.once("close", resolve)),
    write,
    end,
    kill: (signal) => {
      child.kill(signal);
    },
  };
}

export async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

export async function waitForLoopbackPort(port: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !signal?.aborted) {
    const ready = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port });
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        socket.destroy();
        resolve(value);
      };
      const onAbort = () => finish(false);
      signal?.addEventListener("abort", onAbort, { once: true });
      socket.setTimeout(100);
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.once("timeout", () => finish(false));
    });
    if (ready) return true;
    if (signal?.aborted) return false;
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      timer = setTimeout(finish, 25);
      if (signal?.aborted) finish();
      else signal?.addEventListener("abort", finish, { once: true });
    });
  }
  return false;
}

const LOOPBACK_LISTENER_NAME = /^(?:127\.0\.0\.1|\[::1\]|\*):(\d+)$/u;

function parseNonNegativeSafeInt(value: string): number | undefined {
  if (!/^\d+$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parseLsofRecords(output: string): Array<{ pid?: number; uid?: number; names: string[] }> {
  const records: Array<{ pid?: number; uid?: number; names: string[] }> = [];
  let current: { pid?: number; uid?: number; names: string[] } | undefined;
  for (const line of output.split("\n")) {
    const field = line.slice(0, 1);
    const value = line.slice(1);
    if (field === "p") {
      current = { pid: parseNonNegativeSafeInt(value), names: [] };
      records.push(current);
    } else if (field === "u" && current) {
      current.uid = parseNonNegativeSafeInt(value);
    } else if (field === "n" && current) {
      current.names.push(value);
    }
  }
  return records;
}

// The reserved port is free until ssh binds it, so whatever answers there may belong to another process.
export async function verifyLoopbackListenerPid(pid: number, port: number, signal: AbortSignal): Promise<boolean> {
  if (process.platform !== "darwin") return true;
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535 ||
    signal.aborted
  )
    return false;
  const output = await new Promise<string>((resolve) => {
    execFile(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-Fpn", "-p", String(pid), `-iTCP:${port}`, "-sTCP:LISTEN"],
      { timeout: 3_000, signal, env: { PATH: "/usr/bin:/bin:/usr/sbin", LC_ALL: "C" } },
      (error, stdout) => resolve(error ? "" : stdout),
    );
  });
  return parseLsofRecords(output).some(
    (record) =>
      record.pid === pid &&
      record.names.some((name) => {
        const match = LOOPBACK_LISTENER_NAME.exec(name);
        return match !== null && parseNonNegativeSafeInt(match[1]!) === port;
      }),
  );
}

// The local registration names a loopback port, but a different local account can take over a stale one.
export async function verifyLoopbackPortOwner(
  port: number,
  uid: number | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (process.platform !== "darwin") return true;
  if (
    uid === undefined ||
    !Number.isSafeInteger(uid) ||
    uid < 0 ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535 ||
    signal?.aborted
  )
    return false;
  const output = await new Promise<string>((resolve) => {
    execFile(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-Fpun", `-iTCP:${port}`, "-sTCP:LISTEN"],
      { timeout: 3_000, signal, env: { PATH: "/usr/bin:/bin:/usr/sbin", LC_ALL: "C" } },
      (error, stdout) => resolve(error ? "" : stdout),
    );
  });
  const listeners = parseLsofRecords(output).filter((record) =>
    record.names.some((name) => {
      const match = /:(\d+)$/u.exec(name);
      return match !== null && parseNonNegativeSafeInt(match[1]!) === port;
    }),
  );
  return (
    listeners.length > 0 &&
    listeners.every((listener) => listener.pid !== undefined && listener.pid > 0 && listener.uid === uid)
  );
}

export async function terminateProcessGroup(child: OpenCodeProcess): Promise<void> {
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
  } else {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
  let exited = false;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    child.exited.then(() => {
      exited = true;
      return false;
    }),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), 500);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
  if (!timedOut || exited) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {}
}
