import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getOrCreateHostIdentity, readHostIdentity } from "../src/runtime/host-identity.js";

const VALID_HOST_ID = "11111111-2222-4333-8444-555555555555";
const TARGET_HOST_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const MAX_HOST_FILE_BYTES = 65536;

async function isolateState(context: TestContext): Promise<{
  root: string;
  stateDir: string;
  hostPath: string;
  bridgePath: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "host-identity-"));
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
  };
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.LOCALAPPDATA = root;
  context.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const base = process.platform === "darwin" ? join(root, "Library", "Application Support") : root;
  const stateDir = join(base, "AgentDeck");
  return {
    root,
    stateDir,
    hostPath: join(stateDir, "host.json"),
    bridgePath: join(stateDir, "codex-micro-bridge.json"),
  };
}

function padJson(value: unknown, targetBytes: number): string {
  const body = JSON.stringify(value);
  const padding = targetBytes - Buffer.byteLength(body, "utf8");
  assert.ok(padding >= 0, `fixture exceeds target size ${targetBytes}`);
  return `${body}${" ".repeat(padding)}`;
}

async function writeValidHost(path: string, codexVersion = "0.9.0"): Promise<void> {
  const platform = process.platform === "darwin" ? "darwin" : "win32";
  await writeFile(
    path,
    `${JSON.stringify({ hostId: VALID_HOST_ID, hostName: hostname(), platform, codexVersion }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

test("creates state directory with mode 0700 and reads valid host.json and codex-micro-bridge.json", async (context) => {
  const { stateDir, hostPath, bridgePath } = await isolateState(context);
  const created = await getOrCreateHostIdentity();

  assert.equal(created.platform, process.platform === "darwin" ? "darwin" : "win32");
  assert.equal(created.hostName, hostname());
  assert.equal(created.codexVersion, undefined);
  assert.deepEqual(await readHostIdentity(), created);
  if (process.platform !== "win32") {
    assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
    assert.equal((await stat(hostPath)).mode & 0o777, 0o600);
  }

  await writeFile(bridgePath, JSON.stringify({ codexVersion: "1.2.3" }), "utf8");
  const updated = await getOrCreateHostIdentity();
  assert.equal(updated.hostId, created.hostId);
  assert.equal(updated.codexVersion, "1.2.3");
  assert.deepEqual(await readHostIdentity(), updated);
});

test("accepts valid host.json and codex-micro-bridge.json at exactly 65536 bytes", async (context) => {
  const { stateDir, hostPath, bridgePath } = await isolateState(context);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const platform = process.platform === "darwin" ? "darwin" : "win32";
  const exactHost = padJson({ hostId: VALID_HOST_ID, hostName: hostname(), platform }, MAX_HOST_FILE_BYTES);
  const exactBridge = padJson({ codexVersion: "2.3.4" }, MAX_HOST_FILE_BYTES);
  assert.equal(Buffer.byteLength(exactHost, "utf8"), MAX_HOST_FILE_BYTES);
  assert.equal(Buffer.byteLength(exactBridge, "utf8"), MAX_HOST_FILE_BYTES);

  await writeFile(hostPath, exactHost, "utf8");
  await writeFile(bridgePath, exactBridge, "utf8");

  assert.deepEqual(await readHostIdentity(hostPath), {
    hostId: VALID_HOST_ID,
    hostName: hostname(),
    platform,
  });
  const merged = await getOrCreateHostIdentity(hostPath);
  assert.equal(merged.hostId, VALID_HOST_ID);
  assert.equal(merged.codexVersion, "2.3.4");
});

test("rejects oversized host.json and codex-micro-bridge.json above 65536 bytes", async (context) => {
  const { stateDir, hostPath, bridgePath } = await isolateState(context);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const platform = process.platform === "darwin" ? "darwin" : "win32";
  const oversizedHost = padJson({ hostId: VALID_HOST_ID, hostName: hostname(), platform }, MAX_HOST_FILE_BYTES + 1);
  const oversizedBridge = padJson({ codexVersion: "9.9.9" }, MAX_HOST_FILE_BYTES + 1);
  assert.equal(Buffer.byteLength(oversizedHost, "utf8"), MAX_HOST_FILE_BYTES + 1);
  assert.equal(Buffer.byteLength(oversizedBridge, "utf8"), MAX_HOST_FILE_BYTES + 1);

  await writeFile(hostPath, oversizedHost, "utf8");
  await writeFile(bridgePath, oversizedBridge, "utf8");
  assert.equal(await readHostIdentity(hostPath), null);

  await writeValidHost(hostPath, "0.9.0");
  const preserved = await getOrCreateHostIdentity(hostPath);
  assert.equal(preserved.hostId, VALID_HOST_ID);
  assert.equal(preserved.codexVersion, "0.9.0");
});

test("rejects directory entries at host.json and codex-micro-bridge.json", async (context) => {
  const { stateDir, hostPath, bridgePath } = await isolateState(context);
  await mkdir(hostPath, { recursive: true });
  await mkdir(bridgePath, { recursive: true });
  assert.equal(await readHostIdentity(hostPath), null);

  const otherHostPath = join(stateDir, "alt", "host.json");
  await mkdir(join(stateDir, "alt"), { recursive: true });
  await mkdir(join(stateDir, "alt", "codex-micro-bridge.json"), { recursive: true });
  await writeValidHost(otherHostPath, "0.9.0");
  const preserved = await getOrCreateHostIdentity(otherHostPath);
  assert.equal(preserved.hostId, VALID_HOST_ID);
  assert.equal(preserved.codexVersion, "0.9.0");
});

test("rejects symlinked host.json and codex-micro-bridge.json without following them", {
  skip: process.platform === "win32",
}, async (context) => {
  const { root, stateDir, hostPath, bridgePath } = await isolateState(context);
  const outsideDir = join(root, "outside");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(outsideDir, { recursive: true, mode: 0o700 });

  const realHost = join(outsideDir, "host.json");
  const realBridge = join(outsideDir, "codex-micro-bridge.json");
  await writeFile(
    realHost,
    JSON.stringify({ hostId: TARGET_HOST_ID, hostName: "symlink-target", platform: "darwin" }),
    "utf8",
  );
  await writeFile(realBridge, JSON.stringify({ codexVersion: "9.9.9" }), "utf8");

  await symlink(realHost, hostPath);
  assert.equal(await readHostIdentity(hostPath), null);

  await rm(hostPath);
  await writeValidHost(hostPath, "0.9.0");
  await symlink(realBridge, bridgePath);
  const preserved = await getOrCreateHostIdentity(hostPath);
  assert.equal(preserved.hostId, VALID_HOST_ID);
  assert.equal(preserved.codexVersion, "0.9.0");
});

test("rejects FIFO at host.json and codex-micro-bridge.json without hanging", {
  skip: process.platform === "win32",
  timeout: 5_000,
}, async (context) => {
  const { stateDir, hostPath, bridgePath } = await isolateState(context);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  execFileSync("/usr/bin/mkfifo", [hostPath]);
  execFileSync("/usr/bin/mkfifo", [bridgePath]);

  assert.equal(await readHostIdentity(hostPath), null);

  const otherDir = join(stateDir, "alt");
  const otherHostPath = join(otherDir, "host.json");
  const otherBridgePath = join(otherDir, "codex-micro-bridge.json");
  await mkdir(otherDir, { recursive: true, mode: 0o700 });
  await writeValidHost(otherHostPath, "0.9.0");
  execFileSync("/usr/bin/mkfifo", [otherBridgePath]);

  const preserved = await getOrCreateHostIdentity(otherHostPath);
  assert.equal(preserved.hostId, VALID_HOST_ID);
  assert.equal(preserved.codexVersion, "0.9.0");
});

test("rejects host.json and codex-micro-bridge.json owned by a different uid on POSIX", {
  skip: process.platform === "win32",
}, async (context) => {
  const { stateDir, hostPath, bridgePath } = await isolateState(context);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeValidHost(hostPath, "0.9.0");
  await writeFile(bridgePath, JSON.stringify({ codexVersion: "9.9.9" }), "utf8");

  const originalGetuid = process.getuid;
  assert.ok(typeof originalGetuid === "function");
  const actualUid = originalGetuid();
  process.getuid = () => actualUid + 1;
  context.after(() => {
    process.getuid = originalGetuid;
  });

  assert.equal(await readHostIdentity(hostPath), null);
  const recreated = await getOrCreateHostIdentity(hostPath);
  assert.notEqual(recreated.hostId, VALID_HOST_ID);
  assert.equal(recreated.codexVersion, undefined);
});
