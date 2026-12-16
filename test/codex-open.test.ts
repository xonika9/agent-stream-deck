import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { win32 } from "node:path";
import test, { type TestContext } from "node:test";
import { codexOpenSpec, codexThreadUrl, openCodexThread } from "#codex";

type StubChild = EventEmitter & { stderr: EventEmitter; kills: number; kill: () => boolean };

function stubSpawn(context: TestContext) {
  const children: StubChild[] = [];
  const calls: Array<{ executable: string; args: readonly string[]; options: unknown }> = [];
  const mocked = context.mock.method(
    childProcess,
    "spawn",
    (executable: string, args: readonly string[], options: unknown) => {
      calls.push({ executable, args, options });
      const child = new EventEmitter() as StubChild;
      child.stderr = new EventEmitter();
      child.kills = 0;
      child.kill = () => {
        child.kills++;
        return true;
      };
      children.push(child);
      return child as unknown as ReturnType<typeof childProcess.spawn>;
    },
  );
  syncBuiltinESMExports();
  context.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  return { children, calls };
}

function currentPlatformSpec(): { executable: string; args: string[]; windowsHide: boolean } {
  if (process.platform === "darwin") {
    return { executable: "/usr/bin/open", args: ["codex://threads/new"], windowsHide: false };
  }
  assert.equal(process.platform, "win32");
  return {
    executable: win32.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-Command",
      "Start-Process -FilePath 'codex://threads/new'",
    ],
    windowsHide: true,
  };
}

test("Codex task deep links only accept task UUIDs or new", () => {
  assert.equal(codexThreadUrl("new"), "codex://threads/new");
  assert.equal(
    codexThreadUrl("019f6de7-44c2-7fe2-9d17-9322c952e626"),
    "codex://threads/019f6de7-44c2-7fe2-9d17-9322c952e626",
  );
  assert.throws(() => codexThreadUrl("../../settings"), /Invalid Codex task ID/);
});

test("Codex links use native launchers on Windows and macOS", () => {
  const windows = codexOpenSpec("new", "win32", "C:\\Windows");
  assert.deepEqual(windows, {
    executable: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-Command",
      "Start-Process -FilePath 'codex://threads/new'",
    ],
    windowsHide: true,
  });
  const mac = codexOpenSpec("new", "darwin");
  assert.deepEqual(mac, { executable: "/usr/bin/open", args: ["codex://threads/new"], windowsHide: false });
  assert.throws(() => codexOpenSpec("new", "linux"), /unsupported/);
});

test("New Task opener resolves on success, rejects spawn errors, and ignores late events", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { children, calls } = stubSpawn(context);
  const spec = currentPlatformSpec();
  const opened = openCodexThread("new");
  assert.deepEqual(calls, [
    {
      executable: spec.executable,
      args: spec.args,
      options: { windowsHide: spec.windowsHide, stdio: ["ignore", "ignore", "ignore"] },
    },
  ]);
  children[0]!.emit("exit", 0);
  await opened;
  context.mock.timers.tick(6_000);
  children[0]!.emit("error", new Error("late fixture error"));
  await Promise.resolve();
  assert.equal(children[0]!.kills, 0);

  const failed = openCodexThread("new");
  const spawnError = new Error("spawn fixture failure");
  children[1]!.emit("error", spawnError);
  await assert.rejects(failed, (error) => error === spawnError);
  context.mock.timers.tick(6_000);
  assert.equal(children[1]!.kills, 0);
});

test("New Task opener discards launcher stderr from errors", async (context) => {
  const { children } = stubSpawn(context);
  const opened = openCodexThread("new");
  const fixture = `PRIVATE_FIXTURE_STDERR_${"x".repeat(256 * 1024)}`;
  children[0]!.stderr.emit("data", fixture);
  children[0]!.emit("exit", 7);
  await assert.rejects(opened, (error: Error) => {
    assert.equal(error.message, "Codex link could not be opened (7).");
    assert.doesNotMatch(error.message, /PRIVATE_FIXTURE_STDERR_/u);
    return true;
  });
});

test("New Task opener times out at five seconds, terminates the child once, and ignores late exit", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { children } = stubSpawn(context);
  let settleCount = 0;
  let outcome = "";
  const opened = openCodexThread("new").then(
    () => {
      settleCount++;
      outcome = "resolved";
    },
    (error: Error) => {
      settleCount++;
      outcome = error.message;
    },
  );
  await Promise.resolve();
  context.mock.timers.tick(4_999);
  await Promise.resolve();
  assert.equal(settleCount, 0);
  assert.equal(children[0]!.kills, 0);
  context.mock.timers.tick(1);
  await opened;
  assert.equal(settleCount, 1);
  assert.equal(outcome, "Codex link could not be opened (timed out after 5 seconds).");
  assert.equal(children[0]!.kills, 1);

  children[0]!.emit("exit", 0);
  children[0]!.emit("error", new Error("PRIVATE_FIXTURE_LATE_ERROR"));
  context.mock.timers.tick(5_000);
  await Promise.resolve();
  assert.equal(settleCount, 1);
  assert.equal(outcome, "Codex link could not be opened (timed out after 5 seconds).");
  assert.equal(children[0]!.kills, 1);
});
