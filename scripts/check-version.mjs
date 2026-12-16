import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertLockfileMatchesPackage, assertManifestMatchesPackage } from "./release-version.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const manifest = JSON.parse(await readFile(join(root, "static", "manifest.json"), "utf8"));
const lockfile = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
assertManifestMatchesPackage(packageJson.version, manifest.Version);
assertLockfileMatchesPackage(packageJson.version, lockfile);
console.log(`Version ${packageJson.version} matches manifest ${manifest.Version} and lockfile root entries.`);
