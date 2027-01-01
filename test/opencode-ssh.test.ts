import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import type { OpenCodeProcess } from "../src/opencode/contracts.js";
import {
  parseSshTarget,
  sshCommonArgs,
  sshTunnelArgs,
  terminateProcessGroup,
  tokenize,
  verifyLoopbackListenerPid,
  verifyLoopbackPortOwner,
} from "../src/opencode/ssh.js";

const LSOF_PLATFORM_SKIP = process.platform !== "darwin" ? "lsof verification runs only on macOS" : false;

function mockExecFile(context: TestContext, respond: (command: string, args: string[]) => string | Error): void {
  context.mock.method(childProcess, "execFile", ((
    command: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string) => void,
  ) => {
    const result = respond(command, args);
    if (result instanceof Error) callback(result, "");
    else callback(null, result);
  }) as never);
  syncBuiltinESMExports();
  context.after(() => {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test("parseSshTarget accepts plain hosts, users, ports, identities, and allowlisted options", () => {
  assert.deepEqual(parseSshTarget("remote-host"), { host: "remote-host", args: [] });
  assert.deepEqual(parseSshTarget("ssh remote-host"), { host: "remote-host", args: [] });
  assert.deepEqual(parseSshTarget("user@remote-host"), { host: "user@remote-host", args: [] });
  assert.deepEqual(parseSshTarget("-p 2222 remote-host"), { host: "remote-host", args: ["-p", "2222"] });
  assert.deepEqual(parseSshTarget("-p2222 remote-host"), { host: "remote-host", args: ["-p", "2222"] });
  assert.deepEqual(parseSshTarget('-i "/tmp/key with space" remote-host'), {
    host: "remote-host",
    args: ["-i", "/tmp/key with space"],
  });
  assert.deepEqual(parseSshTarget("ssh -p 1 -p 65535 -i id_key user@remote-host"), {
    host: "user@remote-host",
    args: ["-p", "1", "-p", "65535", "-i", "id_key"],
  });
  assert.deepEqual(parseSshTarget("-4 -C -a -6 [2001:db8::1]"), {
    host: "[2001:db8::1]",
    args: ["-4", "-C", "-a", "-6"],
  });
  for (const option of [
    "HostName=bastion.example.com",
    "User=deploy",
    "Port=2222",
    "IdentityFile=/tmp/id_ed25519",
    "IdentityAgent=/tmp/agent.sock",
    "IdentitiesOnly=yes",
    "ProxyJump=bastion",
    "ProxyCommand=nc %h %p",
    "ConnectTimeout=5",
    "AddressFamily=inet",
  ]) {
    assert.deepEqual(parseSshTarget(`-o "${option}" remote-host`), {
      host: "remote-host",
      args: ["-o", option],
    });
  }
  assert.deepEqual(parseSshTarget("-o proxycommand=nc remote-host"), {
    host: "remote-host",
    args: ["-o", "proxycommand=nc"],
  });
  assert.deepEqual(parseSshTarget("-oConnectTimeout=5 remote-host"), {
    host: "remote-host",
    args: ["-o", "ConnectTimeout=5"],
  });
});

test("parseSshTarget rejects command-executing and disallowed options", () => {
  for (const option of [
    "LocalCommand=/bin/sh -c id",
    "PermitLocalCommand=yes",
    "RemoteCommand=id",
    "StrictHostKeyChecking=no",
    "UserKnownHostsFile=/tmp/known_hosts",
  ]) {
    assert.throws(() => parseSshTarget(`-o "${option}" remote-host`), { message: "ssh-option" });
  }
  for (const input of [
    "-L 8080:127.0.0.1:80 remote-host",
    "-R 8080:127.0.0.1:80 remote-host",
    "-D 1080 remote-host",
    "-x remote-host",
    "-- remote-host",
    "-o",
    "-p",
  ]) {
    assert.throws(() => parseSshTarget(input), { message: "ssh-option" });
  }
});

test("parseSshTarget rejects leading-dash hostnames and malformed targets", () => {
  for (const input of ["-host", "ssh -host", "-p 22 --host"]) {
    assert.throws(() => parseSshTarget(input), /ssh-(?:option|host)/u);
  }
  for (const port of ["0", "65536", "-1", "abc", "22.5", "99999"]) {
    assert.throws(() => parseSshTarget(`-p ${port} remote-host`), /ssh-(?:port|option)/u);
  }
  for (const input of ["", "ssh", "remote host", "host;id", "host$(id)", "user:pass@remote-host", "a".repeat(513)]) {
    assert.throws(() => parseSshTarget(input), { message: "ssh-host" });
  }
  for (const input of ["remote-host\nother", "remote-host\0", "a".repeat(2049)]) {
    assert.throws(() => parseSshTarget(input), { message: "ssh-target" });
  }
  assert.throws(() => parseSshTarget('"remote-host'), { message: "ssh-quote" });
  assert.throws(() => parseSshTarget("-i 'unterminated remote-host"), { message: "ssh-quote" });
});

test("tokenize handles quoting and backslash escapes and rejects unclosed quotes", () => {
  assert.deepEqual(tokenize('ssh -i "/tmp/key with space" host'), ["ssh", "-i", "/tmp/key with space", "host"]);
  assert.deepEqual(tokenize("ssh -o 'ProxyCommand=nc %h %p' host"), ["ssh", "-o", "ProxyCommand=nc %h %p", "host"]);
  assert.deepEqual(tokenize("ssh -i /tmp/key\\ with\\ space host"), ["ssh", "-i", "/tmp/key with space", "host"]);
  assert.deepEqual(tokenize('"/tmp/my\\ key"'), ["/tmp/my key"]);
  assert.deepEqual(tokenize('a"b c"d'), ["ab cd"]);
  assert.deepEqual(tokenize("  a\tb  "), ["a", "b"]);
  assert.deepEqual(tokenize(""), []);
  assert.throws(() => tokenize('ssh "unterminated remote-host'), { message: "ssh-quote" });
  assert.throws(() => tokenize("ssh 'unterminated remote-host"), { message: "ssh-quote" });
});

test("SSH argument builders keep literal safety options", () => {
  assert.deepEqual(sshCommonArgs(["-p", "2222"]), [
    "-T",
    "-p",
    "2222",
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
  ]);
  assert.deepEqual(sshTunnelArgs(["-T"], "127.0.0.1:12345:127.0.0.1:5432", "remote-host"), [
    "-T",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-L",
    "127.0.0.1:12345:127.0.0.1:5432",
    "-N",
    "remote-host",
  ]);
});

test("verifyLoopbackListenerPid invokes lsof -Fpn and accepts IPv4, IPv6, and wildcard loopback listeners with spaces in command name", {
  skip: LSOF_PLATFORM_SKIP,
}, async (context) => {
  const calls: Array<{ command: string; args: string[] }> = [];
  let nextOutput = "";
  mockExecFile(context, (command, args) => {
    calls.push({ command, args: [...args] });
    return nextOutput;
  });
  const { signal } = new AbortController();

  for (const address of ["127.0.0.1:43123", "[::1]:43123", "*:43123"]) {
    nextOutput = `p7502\ncMy SSH Helper\nf13\nn${address}\n`;
    assert.equal(await verifyLoopbackListenerPid(7502, 43123, signal), true, address);
  }

  assert.deepEqual(calls[0], {
    command: "/usr/sbin/lsof",
    args: ["-nP", "-a", "-Fpn", "-p", "7502", "-iTCP:43123", "-sTCP:LISTEN"],
  });
});

test("verifyLoopbackListenerPid rejects mismatched PIDs, ports, non-loopback addresses, malformed PIDs, and spoofed command lines", {
  skip: LSOF_PLATFORM_SKIP,
}, async (context) => {
  let nextOutput = "";
  let calls = 0;
  mockExecFile(context, () => {
    calls++;
    return nextOutput;
  });
  const { signal } = new AbortController();

  for (const [label, output] of [
    ["mismatched pid", "p7503\nf13\nn127.0.0.1:43123\n"],
    ["mismatched port", "p7502\nf13\nn127.0.0.1:43124\n"],
    ["non-loopback address", "p7502\nf13\nn192.168.1.10:43123\n"],
    ["established socket", "p7502\nf13\nn127.0.0.1:43123->127.0.0.1:54321\n"],
    ["spoofed command line", "p9999\ncssh 7502 TCP 127.0.0.1:43123 (LISTEN)\nf13\nn127.0.0.1:43123\n"],
    ["empty pid field", "p\nf13\nn127.0.0.1:43123\n"],
    ["non-numeric pid field", "p7502x\nf13\nn127.0.0.1:43123\n"],
    ["human-readable output", "My SSH 7502 user 13u IPv4 0x0 0t0 TCP 127.0.0.1:43123 (LISTEN)\n"],
    ["missing p header", "f13\nn127.0.0.1:43123\n"],
  ] as const) {
    nextOutput = output;
    assert.equal(await verifyLoopbackListenerPid(7502, 43123, signal), false, label);
  }

  assert.equal(await verifyLoopbackListenerPid(0, 43123, signal), false);
  assert.equal(await verifyLoopbackListenerPid(-1, 43123, signal), false);
  assert.equal(await verifyLoopbackListenerPid(7502, 0, signal), false);
  assert.equal(await verifyLoopbackListenerPid(7502, 65536, signal), false);
  assert.equal(await verifyLoopbackListenerPid(7502, 43123, AbortSignal.abort()), false);
  assert.equal(calls, 9);
});

test("verifyLoopbackPortOwner strictly validates numeric UID and PID fields", {
  skip: LSOF_PLATFORM_SKIP,
}, async (context) => {
  const calls: Array<{ command: string; args: string[] }> = [];
  let nextOutput = "";
  mockExecFile(context, (command, args) => {
    calls.push({ command, args: [...args] });
    return nextOutput;
  });

  nextOutput = "p7502\ncMy OpenCode App\nu501\nf13\nn127.0.0.1:4096\n";
  assert.equal(await verifyLoopbackPortOwner(4096, 501), true);
  assert.deepEqual(calls[0], {
    command: "/usr/sbin/lsof",
    args: ["-nP", "-a", "-Fpun", "-iTCP:4096", "-sTCP:LISTEN"],
  });

  // Explicit root UID "0" is accepted when requested, while empty/non-numeric UIDs never coerce to 0.
  nextOutput = "p7502\nu0\nf13\nn127.0.0.1:4096\n";
  assert.equal(await verifyLoopbackPortOwner(4096, 0), true);
  assert.equal(await verifyLoopbackPortOwner(4096, 501), false);

  for (const [label, output, expectedUid] of [
    ["empty u field for root", "p7502\nu\nf13\nn127.0.0.1:4096\n", 0],
    ["empty u field for non-root", "p7502\nu\nf13\nn127.0.0.1:4096\n", 501],
    ["non-numeric u field", "p7502\nuabc\nf13\nn127.0.0.1:4096\n", 501],
    ["trailing text in u field", "p7502\nu501x\nf13\nn127.0.0.1:4096\n", 501],
    ["leading space in u field", "p7502\nu 501\nf13\nn127.0.0.1:4096\n", 501],
    ["unsafe integer u field", "p7502\nu9007199254740993\nf13\nn127.0.0.1:4096\n", 9007199254740992],
    ["missing u field", "p7502\nf13\nn127.0.0.1:4096\n", 501],
    ["trailing empty u field", "p7502\nu501\nu\nf13\nn127.0.0.1:4096\n", 501],
    ["second listener empty u field", "p7502\nu501\nn127.0.0.1:4096\np7503\nu\nn[::1]:4096\n", 0],
    ["empty p field", "p\nu501\nn127.0.0.1:4096\n", 501],
    ["zero p field", "p0\nu501\nn127.0.0.1:4096\n", 501],
    ["non-numeric p field", "pabc\nu501\nn127.0.0.1:4096\n", 501],
    ["mismatched port", "p7502\nu501\nn127.0.0.1:4097\n", 501],
  ] as const) {
    nextOutput = output;
    assert.equal(await verifyLoopbackPortOwner(4096, expectedUid), false, label);
  }

  assert.equal(await verifyLoopbackPortOwner(4096, undefined), false);
  assert.equal(await verifyLoopbackPortOwner(4096, -1), false);
  assert.equal(await verifyLoopbackPortOwner(4096, Number.NaN), false);
  assert.equal(await verifyLoopbackPortOwner(4096, 501.5), false);
  assert.equal(await verifyLoopbackPortOwner(0, 501), false);
  assert.equal(await verifyLoopbackPortOwner(4096, 501, AbortSignal.abort()), false);
});

function createFakeProcess(
  pid: number,
  exited: Promise<number | null>,
  onKill?: (signal: NodeJS.Signals | number | undefined) => void,
): OpenCodeProcess {
  return {
    pid,
    stdout: "",
    stderr: "",
    exited,
    write() {},
    end() {},
    kill(signal) {
      onKill?.(signal);
    },
  };
}

test("terminateProcessGroup clears the 500 ms timer and skips SIGKILL when child exits on SIGTERM", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const processSignals: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = [];
  const childSignals: Array<NodeJS.Signals | number | undefined> = [];
  context.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    processSignals.push({ pid, signal });
    return true;
  });

  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const scheduled: Array<{ delay: number | undefined; handle: unknown; unrefCalled: boolean }> = [];
  const cleared: unknown[] = [];
  context.mock.method(globalThis, "setTimeout", ((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const handle = realSetTimeout(fn, delay, ...args);
    const entry = { delay, handle, unrefCalled: false };
    if (handle && typeof handle === "object" && "unref" in handle && typeof handle.unref === "function") {
      const originalUnref = handle.unref.bind(handle);
      handle.unref = () => {
        entry.unrefCalled = true;
        return originalUnref();
      };
    }
    scheduled.push(entry);
    return handle;
  }) as typeof setTimeout);
  context.mock.method(globalThis, "clearTimeout", ((handle?: ReturnType<typeof setTimeout>) => {
    cleared.push(handle);
    return realClearTimeout(handle);
  }) as typeof clearTimeout);

  const child = createFakeProcess(4321, Promise.resolve(0), (signal) => {
    childSignals.push(signal);
  });

  await terminateProcessGroup(child);

  if (process.platform !== "win32") {
    assert.deepEqual(processSignals, [{ pid: -4321, signal: "SIGTERM" }]);
    assert.deepEqual(childSignals, []);
  } else {
    assert.deepEqual(processSignals, []);
    assert.deepEqual(childSignals, ["SIGTERM"]);
  }
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]!.delay, 500);
  assert.equal(scheduled[0]!.unrefCalled, true);
  assert.deepEqual(cleared, [scheduled[0]!.handle]);

  context.mock.timers.tick(500);
  await Promise.resolve();

  if (process.platform !== "win32") {
    assert.deepEqual(processSignals, [{ pid: -4321, signal: "SIGTERM" }]);
  } else {
    assert.deepEqual(childSignals, ["SIGTERM"]);
  }
});

test("terminateProcessGroup sends SIGKILL only after the 500 ms grace period expires", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const processSignals: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = [];
  const childSignals: Array<NodeJS.Signals | number | undefined> = [];
  context.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    processSignals.push({ pid, signal });
    return true;
  });

  const child = createFakeProcess(4322, new Promise<number | null>(() => {}), (signal) => {
    childSignals.push(signal);
  });

  let settled = false;
  const terminating = terminateProcessGroup(child).then(() => {
    settled = true;
  });

  await Promise.resolve();
  if (process.platform !== "win32") {
    assert.deepEqual(processSignals, [{ pid: -4322, signal: "SIGTERM" }]);
  } else {
    assert.deepEqual(childSignals, ["SIGTERM"]);
  }
  assert.equal(settled, false);

  context.mock.timers.tick(499);
  await Promise.resolve();
  if (process.platform !== "win32") {
    assert.deepEqual(processSignals, [{ pid: -4322, signal: "SIGTERM" }]);
  } else {
    assert.deepEqual(childSignals, ["SIGTERM"]);
  }
  assert.equal(settled, false);

  context.mock.timers.tick(1);
  await terminating;
  assert.equal(settled, true);
  if (process.platform !== "win32") {
    assert.deepEqual(processSignals, [
      { pid: -4322, signal: "SIGTERM" },
      { pid: -4322, signal: "SIGKILL" },
    ]);
    assert.deepEqual(childSignals, []);
  } else {
    assert.deepEqual(processSignals, []);
    assert.deepEqual(childSignals, ["SIGTERM", "SIGKILL"]);
  }
});

test("terminateProcessGroup ignores ESRCH errors from SIGTERM and its fallback", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const processSignals: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = [];
  const childSignals: Array<NodeJS.Signals | number | undefined> = [];
  context.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    processSignals.push({ pid, signal });
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  });

  const child = createFakeProcess(4323, Promise.resolve(0), (signal) => {
    childSignals.push(signal);
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  });

  await terminateProcessGroup(child);

  if (process.platform !== "win32") {
    assert.deepEqual(processSignals, [{ pid: -4323, signal: "SIGTERM" }]);
  } else {
    assert.deepEqual(processSignals, []);
  }
  assert.deepEqual(childSignals, ["SIGTERM"]);

  context.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(childSignals, ["SIGTERM"]);
});
