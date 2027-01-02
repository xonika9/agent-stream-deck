import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, resolve } from "node:path";
import test, { after } from "node:test";
import { promisify } from "node:util";
import { ensurePluginIcons } from "../scripts/plugin-icons.mjs";

const execFileAsync = promisify(execFile);

const expected = {
  "plugin-icon.png": "6d2ae235e40a5f8923661f59ecccba320aafe57a652d0ea6ccd9366a3fdf596b",
  "plugin-icon@2x.png": "64b380818556a74cd1e3ae80b052e312f0872db13346fed1a29686520af536fa",
};

type PreparedBuild = { root: string; output: string };

let preparedBuildRoot: string | undefined;
let preparedBuildPromise: Promise<PreparedBuild> | undefined;

async function awaitAllSettled(tasks: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

async function withTempRoot(prefix: string, run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(resolve(tmpdir(), prefix));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function assertImages(root: string) {
  for (const [name, hash] of Object.entries(expected)) {
    const data = await readFile(resolve(root, "static/imgs", name));
    assert.equal(createHash("sha256").update(data).digest("hex"), hash);
    assert.equal(data.readUInt32BE(16), name.includes("@2x") ? 512 : 256);
    assert.equal(data.readUInt32BE(20), name.includes("@2x") ? 512 : 256);
  }
}

test("standalone generator preserves the original PNG bytes and dimensions", async () => {
  await withTempRoot("plugin-icons-", async (root) => {
    await cp(resolve("scripts/generate-plugin-icons.mjs"), resolve(root, "generator.mjs"));
    await execFileAsync(process.execPath, [resolve(root, "generator.mjs")], { cwd: root });
    await assertImages(root);
  });
});

async function fixture(t: { after: (cleanup: () => Promise<void>) => void }) {
  const root = await mkdtemp(resolve(tmpdir(), "plugin-icons-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(resolve(root, "scripts"));
  await cp(resolve("scripts/generate-plugin-icons.mjs"), resolve(root, "scripts/generate-plugin-icons.mjs"));
  return root;
}

async function copyFixtureState(sourceRoot: string, targetRoot: string): Promise<void> {
  for (const name of ["scripts", "static", "dist"]) {
    await cp(resolve(sourceRoot, name), resolve(targetRoot, name), { recursive: true });
  }
}

type Manifest = {
  Icon?: string;
  CategoryIcon?: string;
  Actions?: Array<{
    UUID?: string;
    Icon?: string;
    PropertyInspectorPath?: string;
    States?: Array<{ Image?: string }>;
  }>;
};

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function manifestImageMissing(output: string, reference: string): Promise<boolean> {
  const extension = extname(reference);
  const base = extension ? reference.slice(0, -extension.length) : reference;
  const candidates = extension ? [extension] : [".png", ".svg"];
  for (const candidate of candidates) {
    const normal = resolve(output, `${base}${candidate}`);
    const scaled = resolve(output, `${base}@2x${candidate}`);
    if ((await fileExists(normal)) && (await fileExists(scaled))) return false;
  }
  return true;
}

async function assertManifestAssets(output: string): Promise<void> {
  const manifest = JSON.parse(await readFile(resolve(output, "manifest.json"), "utf8")) as Manifest;
  assert.ok(Array.isArray(manifest.Actions) && manifest.Actions.length > 0, "packaged manifest must define actions");
  const images = new Set<string>();
  if (manifest.CategoryIcon) images.add(manifest.CategoryIcon);
  if (manifest.Icon) images.add(manifest.Icon);
  const inspectors = new Set<string>();
  for (const action of manifest.Actions) {
    if (action.Icon) images.add(action.Icon);
    for (const state of action.States ?? []) if (state.Image) images.add(state.Image);
    if (action.PropertyInspectorPath) inspectors.add(action.PropertyInspectorPath);
  }
  assert.ok(images.size > 0, "packaged manifest must reference icons");
  assert.ok(inspectors.size > 0, "packaged manifest must reference property inspectors");
  const missingImages: string[] = [];
  for (const reference of images) if (await manifestImageMissing(output, reference)) missingImages.push(reference);
  assert.ok(
    missingImages.length === 0,
    `manifest icon references missing from build output (including @2x): ${missingImages.join(", ")}`,
  );
  const missingInspectors: string[] = [];
  for (const reference of inspectors)
    if (!(await fileExists(resolve(output, reference)))) missingInspectors.push(reference);
  assert.ok(
    missingInspectors.length === 0,
    `manifest property inspector references missing from build output: ${missingInspectors.join(", ")}`,
  );
}

async function copyProjectSources(sourceRoot: string, targetRoot: string): Promise<void> {
  await Promise.all([
    ...["src", "static", "scripts", "package.json"].map((name) =>
      cp(resolve(sourceRoot, name), resolve(targetRoot, name), { recursive: true }),
    ),
    symlink(resolve("node_modules"), resolve(targetRoot, "node_modules"), "junction"),
  ]);
}

async function buildPreparedProject(): Promise<PreparedBuild> {
  const root = await mkdtemp(resolve(tmpdir(), "plugin-icons-build-"));
  preparedBuildRoot = root;
  await copyProjectSources(process.cwd(), root);
  await execFileAsync(process.execPath, ["scripts/build.mjs"], { cwd: root });
  return { root, output: resolve(root, "dist/com.xonika9.codex-deck.sdPlugin") };
}

function getPreparedBuild(): Promise<PreparedBuild> {
  preparedBuildPromise ??= buildPreparedProject();
  return preparedBuildPromise;
}

after(async () => {
  if (preparedBuildPromise) {
    await preparedBuildPromise.catch(() => {});
  }
  if (preparedBuildRoot) {
    await rm(preparedBuildRoot, { recursive: true, force: true });
  }
});

async function ageImages(root: string) {
  for (const name of Object.keys(expected)) {
    await utimes(resolve(root, "static/imgs", name), 1000, 1000);
  }
}

async function assertRewritten(root: string) {
  for (const name of Object.keys(expected)) {
    assert.notEqual((await stat(resolve(root, "static/imgs", name))).mtimeMs, 1_000_000);
  }
}

test("unchanged validated inputs and both outputs avoid rewriting images", async (t) => {
  const root = await fixture(t);
  await ensurePluginIcons(root);
  await assertImages(root);
  await ageImages(root);
  await ensurePluginIcons(root);
  for (const name of Object.keys(expected)) {
    assert.equal((await stat(resolve(root, "static/imgs", name))).mtimeMs, 1_000_000);
  }
});

test("missing, truncated or tampered image restores both outputs", async (t) => {
  const root = await fixture(t);
  await ensurePluginIcons(root);
  for (const name of Object.keys(expected)) {
    for (const damage of ["missing", "truncated", "tampered"]) {
      await ageImages(root);
      const path = resolve(root, "static/imgs", name);
      if (damage === "missing") await rm(path);
      else {
        const bytes = await readFile(path);
        if (damage === "tampered") bytes[bytes.length - 1] = 0;
        await writeFile(path, damage === "truncated" ? bytes.subarray(0, 20) : bytes);
      }
      await ensurePluginIcons(root);
      await assertImages(root);
      await assertRewritten(root);
    }
  }
});

test("missing or damaged marker forces regeneration", async (t) => {
  const root = await fixture(t);
  await ensurePluginIcons(root);
  const marker = resolve(root, "dist/.plugin-icons-cache.json");
  for (const damage of ["missing", "json", "schema", "outputs"]) {
    await ageImages(root);
    if (damage === "missing") await rm(marker);
    else if (damage === "json") await writeFile(marker, "{");
    else {
      const data = JSON.parse(await readFile(marker, "utf8"));
      if (damage === "outputs") data.outputs = {};
      else data.version = 0;
      await writeFile(marker, JSON.stringify(data));
    }
    await ensurePluginIcons(root);
    await assertImages(root);
    await assertRewritten(root);
  }
});

test("edited drawing code executes fresh code in the same helper process", async (t) => {
  const root = await fixture(t);
  await ensurePluginIcons(root);
  const generator = resolve(root, "scripts/generate-plugin-icons.mjs");
  const source = await readFile(generator, "utf8");
  await writeFile(generator, source.replace("let red = 45", "let red = 46"));
  await ensurePluginIcons(root);
  const image = await readFile(resolve(root, "static/imgs/plugin-icon.png"));
  assert.notEqual(createHash("sha256").update(image).digest("hex"), expected["plugin-icon.png"]);
  await writeFile(generator, source);
  await ensurePluginIcons(root);
  await assertImages(root);
});

test("generator modified while running does not stamp a cache marker", async (t) => {
  const root = await fixture(t);
  const generator = resolve(root, "scripts/generate-plugin-icons.mjs");
  const source = await readFile(generator, "utf8");
  await writeFile(
    generator,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(generator)}, "\\n");\n${source}`,
  );
  await ensurePluginIcons(root);
  await assertImages(root);
  await assert.rejects(stat(resolve(root, "dist/.plugin-icons-cache.json")), { code: "ENOENT" });
});

test("mandatory partial image write failure propagates without a valid marker", async (t) => {
  const root = await fixture(t);
  await ensurePluginIcons(root);
  const image = resolve(root, "static/imgs/plugin-icon@2x.png");
  await rm(image);
  await mkdir(image);
  await assert.rejects(ensurePluginIcons(root), (error: NodeJS.ErrnoException) =>
    ["EISDIR", "EPERM", "EACCES"].includes(error.code ?? ""),
  );
  await assert.rejects(stat(resolve(root, "dist/.plugin-icons-cache.json")), { code: "ENOENT" });
  await rm(image, { recursive: true });
  await ensurePluginIcons(root);
  await assertImages(root);
});

test("an unavailable helper cache does not fail valid mandatory image writes", async (t) => {
  const root = await fixture(t);
  await writeFile(resolve(root, "dist"), "a file instead of a cache directory");
  await ensurePluginIcons(root);
  await assertImages(root);
  await ageImages(root);
  await ensurePluginIcons(root);
  await assertRewritten(root);
});

test("full build reuses images and copies them after clearing the package root", async () => {
  const prepared = await getPreparedBuild();
  await awaitAllSettled([
    withTempRoot("plugin-icons-reuse-", async (root) => {
      const output = resolve(root, "dist/com.xonika9.codex-deck.sdPlugin");
      await Promise.all([
        copyProjectSources(prepared.root, root),
        mkdir(output, { recursive: true }).then(() => writeFile(resolve(output, "stale.txt"), "stale")),
      ]);
      await cp(resolve(prepared.root, "dist/.plugin-icons-cache.json"), resolve(root, "dist/.plugin-icons-cache.json"));
      await ageImages(root);
      await execFileAsync(process.execPath, ["scripts/build.mjs"], { cwd: root });
      await assert.rejects(stat(resolve(output, "stale.txt")), { code: "ENOENT" });
      for (const [name, hash] of Object.entries(expected)) {
        assert.equal((await stat(resolve(root, "static/imgs", name))).mtimeMs, 1_000_000);
        assert.equal(
          createHash("sha256")
            .update(await readFile(resolve(output, "static/imgs", name)))
            .digest("hex"),
          hash,
        );
      }
      await assert.rejects(stat(resolve(output, ".plugin-icons-cache.json")), { code: "ENOENT" });
    }),
    withTempRoot("plugin-icons-regen-", async (root) => {
      await copyProjectSources(prepared.root, root);
      await ageImages(root);
      await execFileAsync(process.execPath, ["scripts/build.mjs"], { cwd: root });
      await assertImages(root);
      await assertRewritten(root);
    }),
  ]);
});

test("isolated build packages every manifest inspector and icon with scale variants", async () => {
  const { output } = await getPreparedBuild();
  await assertManifestAssets(output);
});

test("manifest asset verification rejects absent inspectors and missing referenced images independently", async () => {
  const prepared = await getPreparedBuild();
  await withTempRoot("plugin-icons-manifest-", async (root) => {
    const output = resolve(root, "dist/com.xonika9.codex-deck.sdPlugin");
    await cp(prepared.output, output, { recursive: true });
    const assets = [
      { file: "static/imgs/category-icon.svg", reference: "static/imgs/category-icon", kind: "icon" },
      { file: "static/imgs/category-icon@2x.svg", reference: "static/imgs/category-icon", kind: "icon" },
      { file: "static/imgs/key.svg", reference: "static/imgs/key", kind: "icon" },
      { file: "static/imgs/key@2x.svg", reference: "static/imgs/key", kind: "icon" },
      { file: "static/imgs/plugin-icon.png", reference: "static/imgs/plugin-icon", kind: "icon" },
      { file: "static/imgs/plugin-icon@2x.png", reference: "static/imgs/plugin-icon", kind: "icon" },
      {
        file: "static/property-inspector/agent.html",
        reference: "static/property-inspector/agent.html",
        kind: "inspector",
      },
      {
        file: "static/property-inspector/usage-limit.html",
        reference: "static/property-inspector/usage-limit.html",
        kind: "inspector",
      },
      {
        file: "static/property-inspector/usage-overview.html",
        reference: "static/property-inspector/usage-overview.html",
        kind: "inspector",
      },
    ];
    for (const asset of assets) {
      const path = resolve(output, asset.file);
      const contents = await readFile(path);
      await rm(path);
      await assert.rejects(assertManifestAssets(output), (error: Error) => {
        assert.ok(error instanceof Error);
        assert.match(
          error.message,
          asset.kind === "icon"
            ? /manifest icon references missing from build output/
            : /manifest property inspector references missing from build output/,
        );
        assert.ok(error.message.includes(asset.reference), error.message);
        return true;
      });
      await writeFile(path, contents);
    }
    await assertManifestAssets(output);
  });
});

test("a changed Node or zlib environment invalidates the existing marker", async (t) => {
  const templateRoot = await fixture(t);
  await cp(resolve("scripts/plugin-icons.mjs"), resolve(templateRoot, "scripts/plugin-icons.mjs"));
  await ensurePluginIcons(templateRoot);
  await awaitAllSettled(
    (["node", "zlib"] as const).map((key) =>
      withTempRoot(`plugin-icons-env-${key}-`, async (root) => {
        await copyFixtureState(templateRoot, root);
        await ageImages(root);
        const program = `Object.defineProperty(process.versions, ${JSON.stringify(key)}, {value: "other-environment"});
          const {ensurePluginIcons} = await import("./scripts/plugin-icons.mjs"); await ensurePluginIcons();`;
        await execFileAsync(process.execPath, ["--input-type=module", "-e", program], { cwd: root });
        await assertImages(root);
        await assertRewritten(root);
        await ageImages(root);
        await ensurePluginIcons(root);
        await assertRewritten(root);
      }),
    ),
  );
});
