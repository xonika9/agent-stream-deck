import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, rename as renamePath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { finalizeReleaseDirectory } from "./finalize-release.mjs";
import {
  assertLockfileMatchesPackage,
  manifestVersionForPackage,
  nextReleaseVersion,
  releaseVersionForPackage,
} from "./release-version.mjs";

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function parseArguments(argv, env = process.env) {
  const options = {
    version: env.CODEX_DECK_RELEASE_VERSION?.trim() || null,
    macArchive: null,
    nextVersion: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--next-version") {
      options.nextVersion = true;
      continue;
    }
    if (argument === "--version" || argument === "--mac-archive") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${argument}.`);
      if (argument === "--version") options.version = value.trim();
      else options.macArchive = resolve(value);
      index += 1;
      continue;
    }
    throw new Error(`Unknown release option: ${argument}`);
  }
  return options;
}

function assertReleaseVersion(version) {
  if (!/^\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?$/u.test(version)) {
    throw new Error(`Invalid release version: ${version}`);
  }
}

function packageWindowsLauncher(outputPath, { root, platform, run }) {
  const source = join(root, "release", "agent-deck-launcher");
  if (platform === "win32") {
    run("powershell", [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      join(root, "scripts", "package-windows-release.ps1"),
      "-SourcePath",
      source,
      "-OutputPath",
      outputPath,
    ]);
    return;
  }
  run("zip", ["-q", "-r", "-X", outputPath, basename(source)], { cwd: dirname(source) });
}

async function packageMacLauncher(outputPath, { root, platform, run }) {
  if (platform !== "darwin") return false;
  run("zsh", [join(root, "scripts", "package-macos-release.sh"), outputPath]);
  return true;
}

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function removeBestEffort(path, label, warn) {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    warn(`Could not remove ${label} at ${path}: ${String(error)}`);
  }
}

// The audit that follows checks sizes, checksums and local headers; this reads only central-directory names and UNIX modes.
async function validateMacLauncherArchive(archivePath) {
  const label = `macOS launcher archive ${basename(archivePath)}`;
  const modes = new Map();
  try {
    // Load lazily so isolated version-check fixtures that copy prepare-release.mjs alone still run.
    const { readBoundedArchive, readCentralDirectory } = await import("./zip-reader.mjs");
    const archive = await readBoundedArchive(archivePath);
    for (const entry of readCentralDirectory(archive)) {
      if (modes.has(entry.name)) throw new Error(`duplicate ZIP entry ${entry.name}`);
      modes.set(entry.name, entry.mode);
    }
  } catch (error) {
    throw new Error(`${label} is unreadable: ${String(error)}`);
  }
  for (const { name, executable } of [
    { name: "agent-deck-macos.mjs", executable: false },
    { name: "start-agent-deck.sh", executable: true },
    { name: "Start Agent Deck.command", executable: true },
  ]) {
    const mode = modes.get(`agent-deck-launcher-macos/${name}`);
    if (mode === undefined) throw new Error(`${label} is missing ${name}.`);
    if ((mode & 0o170000) !== 0o100000) throw new Error(`${label}: ${name} is not a regular file.`);
    if ((mode & 0o400) !== 0o400) throw new Error(`${label}: ${name} is not readable.`);
    if (executable && (mode & 0o100) !== 0o100) throw new Error(`${label}: ${name} is not executable.`);
  }
}

export async function stageReleaseDirectory(options) {
  const {
    destination,
    pluginSource,
    pluginName,
    windowsArchiveName,
    macArchiveName,
    suppliedMacArchive = null,
    packageWindows,
    packageMac,
    finalize = finalizeReleaseDirectory,
    rename = renamePath,
    warn = console.warn,
  } = options;
  const parent = dirname(destination);
  const name = basename(destination);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, `.${name}.staging-`));
  try {
    await copyFile(pluginSource, join(staging, pluginName));
    await packageWindows(join(staging, windowsArchiveName));
    const macArchive = join(staging, macArchiveName);
    if (suppliedMacArchive) await copyFile(suppliedMacArchive, macArchive);
    if (suppliedMacArchive || (await packageMac(macArchive))) {
      await validateMacLauncherArchive(macArchive);
    } else {
      warn(
        "macOS ZIP omitted. Create it on macOS with scripts/package-macos-release.sh, then rerun with --mac-archive.",
      );
    }
    await finalize(staging, { stdio: "inherit" });
  } catch (error) {
    await removeBestEffort(staging, "staging directory", warn);
    throw error;
  }

  let backup = null;
  if (await pathExists(destination)) {
    backup = join(parent, `.${name}.backup-${randomUUID()}`);
    try {
      await rename(destination, backup);
    } catch (error) {
      await removeBestEffort(staging, "staging directory", warn);
      throw error;
    }
  }
  try {
    await rename(staging, destination);
  } catch (error) {
    let rollbackError = null;
    if (backup) {
      try {
        await rename(backup, destination);
      } catch (restoreError) {
        rollbackError = restoreError;
      }
    }
    await removeBestEffort(staging, "staging directory", warn);
    if (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        `Failed to install ${destination} and restore the previous release from ${backup}.`,
      );
    }
    throw error;
  }
  if (backup) await removeBestEffort(backup, "previous release backup", warn);
  return destination;
}

export async function validateReleaseVersions(releaseRoot, requestedVersion = null) {
  const packageJson = JSON.parse(await readFile(join(releaseRoot, "package.json"), "utf8"));
  const manifest = JSON.parse(await readFile(join(releaseRoot, "static", "manifest.json"), "utf8"));
  const lockfile = JSON.parse(await readFile(join(releaseRoot, "package-lock.json"), "utf8"));
  const expectedReleaseVersion = releaseVersionForPackage(packageJson.version);
  const expectedManifestVersion = manifestVersionForPackage(packageJson.version);
  const version = requestedVersion || expectedReleaseVersion;
  assertReleaseVersion(version);
  assertLockfileMatchesPackage(packageJson.version, lockfile);
  if (version !== expectedReleaseVersion || manifest.Version !== expectedManifestVersion) {
    throw new Error(
      `Release version mismatch: requested=${version}, package=${packageJson.version}, manifest=${manifest.Version}, expected manifest=${expectedManifestVersion}.`,
    );
  }
  return version;
}

export async function runPrepareRelease({
  argv = process.argv.slice(2),
  env = process.env,
  platform = process.platform,
  root = defaultRoot,
  outputsRoot = join(root, "outputs"),
  run = (command, args, options = {}) => execFileSync(command, args, { cwd: root, stdio: "inherit", ...options }),
  capture = (command, args, options = {}) => execFileSync(command, args, { cwd: root, encoding: "utf8", ...options }),
  stage = stageReleaseDirectory,
  log = console.log,
  warn = console.warn,
} = {}) {
  const options = parseArguments(argv, env);
  if (options.nextVersion) {
    const tags = capture("git", ["tag", "--list", "v[0-9]*"]);
    const version = nextReleaseVersion(tags.split("\n").filter(Boolean));
    log(version);
    return { kind: "next-version", version };
  }
  const version = await validateReleaseVersions(root, options.version);
  const npm = platform === "win32" ? "npm.cmd" : "npm";
  // Node refuses to spawn .cmd files on Windows without a shell.
  const runNpm = (args) => run(npm, args, { shell: platform === "win32" });

  runNpm(["run", "lint"]);
  runNpm(["run", "check:boundaries"]);
  runNpm(["run", "check"]);
  runNpm(["test"]);
  runNpm(["run", "validate"]);
  runNpm(["run", "pack"]);

  const output = join(outputsRoot, `release-v${version}`);
  if (dirname(output) !== outputsRoot) throw new Error("Release output escaped the outputs directory.");

  const manifest = JSON.parse(await readFile(join(root, "static", "manifest.json"), "utf8"));
  const pluginName = `${manifest.UUID}.streamDeckPlugin`;
  await stage({
    destination: output,
    pluginSource: join(root, pluginName),
    pluginName,
    windowsArchiveName: `agent-deck-launcher-windows-v${version}.zip`,
    macArchiveName: `agent-deck-launcher-macos-v${version}.zip`,
    suppliedMacArchive: options.macArchive,
    packageWindows: (outputPath) => packageWindowsLauncher(outputPath, { root, platform, run }),
    packageMac: (outputPath) => packageMacLauncher(outputPath, { root, platform, run }),
    warn,
  });
  log(`Release candidate prepared at: ${output}`);
  return { kind: "release", version, output };
}

const invokedAsScript =
  process.argv[1] !== undefined &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
if (invokedAsScript) await runPrepareRelease();
