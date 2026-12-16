import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validateReleaseVersions } from "../scripts/prepare-release.mjs";
import {
  assertLockfileMatchesPackage,
  assertManifestMatchesPackage,
  isCalendarVersion,
  moscowDate,
  nextReleaseVersion,
} from "../scripts/release-version.mjs";

const scriptsDir = fileURLToPath(new URL("../scripts/", import.meta.url));

type LockfileFixture = {
  version?: string;
  packages?: Record<string, { version?: string }>;
};

async function versionFixture(lockfile: LockfileFixture): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codex-deck-version-"));
  await mkdir(join(root, "static"), { recursive: true });
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(join(root, "package.json"), '{"version":"26.12.8.2"}\n', "utf8");
  await writeFile(join(root, "static", "manifest.json"), '{"Version":"26.12.8.2"}\n', "utf8");
  await writeFile(join(root, "package-lock.json"), `${JSON.stringify(lockfile)}\n`, "utf8");
  for (const script of ["check-version.mjs", "release-version.mjs", "prepare-release.mjs", "finalize-release.mjs"]) {
    await cp(join(scriptsDir, script), join(root, "scripts", script));
  }
  return root;
}

test("calendar versions are YY.M.D.N without leading zeros on a real date", () => {
  for (const version of ["26.11.13.1", "26.1.5.12", "27.12.31.1"]) assert.ok(isCalendarVersion(version), version);
  for (const version of ["26.11.03.1", "26.01.5.1", "26.11.13.0", "26.11.13.01", "26.2.30.1", "26.13.1.1", "2.2.2"]) {
    assert.equal(isCalendarVersion(version), false, version);
  }
});

test("the next version continues today's daily sequence and ignores historical SemVer tags", () => {
  const day = { year: 2026, month: 11, day: 3 };
  assert.equal(nextReleaseVersion(["v2.2.2", "v2.2.1"], day), "26.11.3.1");
  assert.equal(nextReleaseVersion(["v26.11.3.2", "v26.11.3.10", "v26.11.2.4"], day), "26.11.3.11");
  assert.equal(nextReleaseVersion(["v26.11.3.4"], { year: 2027, month: 1, day: 1 }), "27.1.1.1");
  assert.throws(() => nextReleaseVersion(["v26.11.4.1"], day), /after the proposed release day/u);
});

test("release days follow the Moscow calendar", () => {
  assert.deepEqual(moscowDate(new Date("2026-11-13T21:30:00Z")), { year: 2026, month: 11, day: 14 });
  assert.deepEqual(moscowDate(new Date("2026-11-13T20:59:00Z")), { year: 2026, month: 11, day: 13 });
});

test("the manifest uses the calendar version unchanged and still reads historical SemVer", () => {
  assert.doesNotThrow(() => assertManifestMatchesPackage("26.11.13.1", "26.11.13.1"));
  assert.throws(() => assertManifestMatchesPackage("26.11.13.1", "26.11.13.1.0"), /does not match/u);
  assert.doesNotThrow(() => assertManifestMatchesPackage("2.2.2", "2.2.2.0"));
  assert.doesNotThrow(() => assertManifestMatchesPackage("2.2.2-hotfix.1", "2.2.2.1"));
  assert.throws(() => assertManifestMatchesPackage("2.2.3", "2.2.2.0"), /does not match/u);
});

test("both root lockfile versions must equal the package version", () => {
  const matching = { version: "26.12.8.2", packages: { "": { version: "26.12.8.2" } } };
  assert.doesNotThrow(() => assertLockfileMatchesPackage("26.12.8.2", matching));
  assert.doesNotThrow(() =>
    assertLockfileMatchesPackage("2.2.2", { version: "2.2.2", packages: { "": { version: "2.2.2" } } }),
  );
  assert.throws(
    () =>
      assertLockfileMatchesPackage("26.12.8.2", { version: "26.12.8.1", packages: { "": { version: "26.12.8.2" } } }),
    /version=26\.12\.8\.1/u,
  );
  assert.throws(
    () =>
      assertLockfileMatchesPackage("26.12.8.2", { version: "26.12.8.2", packages: { "": { version: "26.12.8.1" } } }),
    /packages\[""\]\.version=26\.12\.8\.1/u,
  );
  assert.throws(() => assertLockfileMatchesPackage("26.12.8.2", { version: "26.12.8.2" }), /<missing>/u);
});

test("check:version and release preparation reject either bad lockfile root version before packing", async () => {
  const matching: LockfileFixture = { version: "26.12.8.2", packages: { "": { version: "26.12.8.2" } } };
  const mismatches: Array<[string, LockfileFixture, RegExp]> = [
    ["changed version", { version: "26.12.8.1", packages: { "": { version: "26.12.8.2" } } }, /version=26\.12\.8\.1/u],
    ["removed version", { packages: { "": { version: "26.12.8.2" } } }, /version=<missing>/u],
    [
      "changed packages version",
      { version: "26.12.8.2", packages: { "": { version: "26.12.8.1" } } },
      /packages\[""\]\.version=26\.12\.8\.1/u,
    ],
    ["removed packages version", { version: "26.12.8.2", packages: { "": {} } }, /packages\[""\]\.version=<missing>/u],
  ];

  const matchRoot = await versionFixture(matching);
  try {
    const check = spawnSync(process.execPath, [join(matchRoot, "scripts", "check-version.mjs")], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /Version 26\.12\.8\.2 matches manifest 26\.12\.8\.2 and lockfile root entries\./u);
    assert.equal(await validateReleaseVersions(matchRoot), "26.12.8.2");
  } finally {
    await rm(matchRoot, { recursive: true, force: true });
  }

  for (const [label, lockfile, expected] of mismatches) {
    const root = await versionFixture(lockfile);
    try {
      const check = spawnSync(process.execPath, [join(root, "scripts", "check-version.mjs")], { encoding: "utf8" });
      assert.equal(check.status, 1, label);
      assert.match(check.stderr, /Lockfile versions/u, label);
      assert.match(check.stderr, expected, label);

      await assert.rejects(
        validateReleaseVersions(root),
        (error: Error) => {
          assert.match(error.message, /Lockfile versions/u, label);
          assert.match(error.message, expected, label);
          return true;
        },
        label,
      );

      const release = spawnSync(
        process.execPath,
        [join(root, "scripts", "prepare-release.mjs"), "--version", "26.12.8.2"],
        { encoding: "utf8" },
      );
      assert.equal(release.status, 1, label);
      assert.match(release.stderr, /Lockfile versions/u, label);
      assert.match(release.stderr, expected, label);
      assert.doesNotMatch(`${release.stdout}${release.stderr}`, /Missing script|npm error/u, label);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
