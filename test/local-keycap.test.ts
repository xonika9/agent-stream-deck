import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readLocalKeycapSvg } from "../src/stream-deck/local-keycap.js";

async function isolateState(context: TestContext): Promise<{
  root: string;
  agentDeckIcons: string;
  codexDeckIcons: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "local-keycap-"));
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
  return {
    root,
    agentDeckIcons: join(base, "AgentDeck", "icons"),
    codexDeckIcons: join(base, "CodexDeck", "icons"),
  };
}

test("reads valid local SVG keycaps including +, -, and 64-character IDs", async (context) => {
  const { agentDeckIcons } = await isolateState(context);
  await mkdir(agentDeckIcons, { recursive: true });
  const maxId = `A${"b0._+-".repeat(10)}xyz`;
  assert.equal(maxId.length, 64);

  const fixtures = [
    ["FAST", '<svg viewBox="0 0 24 24"><path d="M1 1h22"/></svg>'],
    ["MIND+", '<svg viewBox="0 0 24 24"><path d="M12 5v14"/></svg>'],
    ["MIND-", '<svg viewBox="0 0 24 24"><path d="M5 12h14"/></svg>'],
    [maxId, '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>'],
  ] as const;

  for (const [id, svg] of fixtures) {
    await writeFile(join(agentDeckIcons, `${id}.svg`), svg, "utf8");
    assert.equal(await readLocalKeycapSvg(id), svg, id);
  }
});

test("rejects with ENOENT when the icons directory or SVG file is missing", async (context) => {
  const { agentDeckIcons } = await isolateState(context);
  await assert.rejects(() => readLocalKeycapSvg("FAST"), { code: "ENOENT" });

  await mkdir(agentDeckIcons, { recursive: true });
  await assert.rejects(() => readLocalKeycapSvg("MISSING"), { code: "ENOENT" });
});

test("falls back to legacy CodexDeck when AgentDeck is absent and prefers AgentDeck when present", async (context) => {
  const { agentDeckIcons, codexDeckIcons } = await isolateState(context);
  const legacySvg = '<svg viewBox="0 0 24 24"><path d="M0 0h10"/></svg>';
  const legacyOnlySvg = '<svg viewBox="0 0 24 24"><path d="M0 0h12"/></svg>';
  const targetSvg = '<svg viewBox="0 0 24 24"><path d="M0 0h20"/></svg>';

  await mkdir(codexDeckIcons, { recursive: true });
  await writeFile(join(codexDeckIcons, "FAST.svg"), legacySvg, "utf8");
  await writeFile(join(codexDeckIcons, "LEGACY.svg"), legacyOnlySvg, "utf8");
  assert.equal(await readLocalKeycapSvg("FAST"), legacySvg);

  await mkdir(agentDeckIcons, { recursive: true });
  await writeFile(join(agentDeckIcons, "FAST.svg"), targetSvg, "utf8");
  assert.equal(await readLocalKeycapSvg("FAST"), targetSvg);
  await assert.rejects(() => readLocalKeycapSvg("LEGACY"), { code: "ENOENT" });
});

test("rejects invalid keycap IDs before touching the filesystem", async (context) => {
  await isolateState(context);
  const invalidIds = [
    "",
    "../FAST",
    "sub/FAST",
    "sub\\FAST",
    ".hidden",
    "-BAD",
    "_BAD",
    "+BAD",
    "FAST svg",
    "A".repeat(65),
  ];

  for (const id of invalidIds) {
    assert.equal(await readLocalKeycapSvg(id), null, JSON.stringify(id));
  }
});

test("rejects symlinked SVG files pointing inside or outside the icons directory", {
  skip: process.platform === "win32" && "symlinks may require elevated privileges on Windows",
}, async (context) => {
  const { root, agentDeckIcons } = await isolateState(context);
  const outsideDir = join(root, "outside");
  await mkdir(agentDeckIcons, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const insideTarget = join(agentDeckIcons, "REAL.svg");
  const outsideTarget = join(outsideDir, "SECRET.svg");
  await writeFile(insideTarget, '<svg viewBox="0 0 24 24"><rect width="4" height="4"/></svg>', "utf8");
  await writeFile(outsideTarget, '<svg viewBox="0 0 24 24"><rect width="8" height="8"/></svg>', "utf8");

  await symlink(insideTarget, join(agentDeckIcons, "LINK_IN.svg"));
  await symlink(outsideTarget, join(agentDeckIcons, "LINK_OUT.svg"));

  assert.equal(await readLocalKeycapSvg("LINK_IN"), null);
  assert.equal(await readLocalKeycapSvg("LINK_OUT"), null);
});

test("rejects non-regular entries such as a directory named after a keycap", async (context) => {
  const { agentDeckIcons } = await isolateState(context);
  await mkdir(join(agentDeckIcons, "FAST.svg"), { recursive: true });

  assert.equal(await readLocalKeycapSvg("FAST"), null);
});

test("accepts an exact 262144-byte SVG and rejects a 262145-byte SVG", async (context) => {
  const { agentDeckIcons } = await isolateState(context);
  await mkdir(agentDeckIcons, { recursive: true });

  const prefix = '<svg viewBox="0 0 24 24"><!--';
  const suffix = "--></svg>";
  const overhead = Buffer.byteLength(prefix, "utf8") + Buffer.byteLength(suffix, "utf8");
  const exactSvg = `${prefix}${"x".repeat(262144 - overhead)}${suffix}`;
  const oversizedSvg = `${prefix}${"x".repeat(262145 - overhead)}${suffix}`;
  assert.equal(Buffer.byteLength(exactSvg, "utf8"), 262144);
  assert.equal(Buffer.byteLength(oversizedSvg, "utf8"), 262145);

  await writeFile(join(agentDeckIcons, "MAX.svg"), exactSvg, "utf8");
  await writeFile(join(agentDeckIcons, "OVER.svg"), oversizedSvg, "utf8");

  assert.equal(await readLocalKeycapSvg("MAX"), exactSvg);
  assert.equal(await readLocalKeycapSvg("OVER"), null);
});
