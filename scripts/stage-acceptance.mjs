import { execFile, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const ACCEPTANCE_CHECKS = [
  { name: "install", command: ["npm", "ci"] },
  { name: "lint", command: ["npm", "run", "lint"] },
  { name: "check:boundaries", command: ["npm", "run", "check:boundaries"] },
  { name: "check", command: ["npm", "run", "check"] },
  { name: "check:version", command: ["npm", "run", "check:version"] },
  { name: "test", command: ["npm", "test"] },
  { name: "validate", command: ["npm", "run", "validate"] },
  { name: "pack", command: ["npm", "run", "pack"] },
  { name: "audit:release", command: ["npm", "run", "audit:release"] },
];

function defaultRepoRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

// Compares real paths, because a symlinked parent (/tmp, /var on macOS) would hide a path inside the repository.
async function assertOutsideRepo(repoRoot, targetPath, displayPath = targetPath) {
  const realRepoRoot = await realpath(repoRoot).catch(() => resolve(repoRoot));
  const absolute = resolve(targetPath);
  const realTarget = join(await realpath(dirname(absolute)), basename(absolute));
  const fromRepo = relative(realRepoRoot, realTarget);
  if (fromRepo !== ".." && !fromRepo.startsWith(`..${sep}`) && !isAbsolute(fromRepo))
    throw new Error(`The acceptance report must be written outside the repository: ${displayPath}`);
  return realTarget;
}

async function assertSafeOutputPath(repoRoot, outputPath) {
  const realOutput = await assertOutsideRepo(repoRoot, outputPath);
  const existing = await lstat(realOutput).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (existing) throw new Error(`The acceptance report path already exists: ${outputPath}`);
}

async function gitHead(repoRoot) {
  const { stdout } = await execFileAsync("git", ["-C", repoRoot, "rev-parse", "HEAD"]);
  return stdout.trim();
}

async function gitStatus(repoRoot) {
  const { stdout } = await execFileAsync("git", ["-C", repoRoot, "status", "--porcelain"]);
  return stdout;
}

async function defaultExportTree({ repoRoot, destDir, revision }) {
  const archive = spawnSync("git", ["-C", repoRoot, "archive", revision], {
    encoding: "buffer",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (archive.status !== 0) throw new Error(`git archive failed: ${String(archive.stderr ?? "")}`);
  const extract = spawnSync("tar", ["-x", "-C", destDir], { input: archive.stdout });
  if (extract.status !== 0) throw new Error(`tar extract failed: ${String(extract.stderr ?? "")}`);
}

// Full suites and release builds print far more than execFile's default 1 MiB buffer.
const CHECK_OUTPUT_BUFFER = 256 * 1024 * 1024;
const OUTPUT_TAIL_CHARS = 4000;

async function defaultRunCheck(check, { cwd }) {
  try {
    await execFileAsync(check.command[0], check.command.slice(1), {
      cwd,
      maxBuffer: CHECK_OUTPUT_BUFFER,
      // npm is npm.cmd on Windows, which Node only runs through a shell.
      shell: process.platform === "win32" && check.command[0] === "npm",
    });
    return { exitCode: 0 };
  } catch (error) {
    const output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    return { exitCode: typeof error.code === "number" ? error.code : 1, outputTail: output.slice(-OUTPUT_TAIL_CHARS) };
  }
}

function skippedRows(checks) {
  return checks.map((check) => ({
    name: check.name,
    command: [...check.command],
    blocking: true,
    status: "skipped",
    exitCode: null,
    durationMs: 0,
  }));
}

export async function runStageAcceptance(options = {}) {
  const repoRoot = options.repoRoot ?? defaultRepoRoot();
  const checks = options.checks ?? ACCEPTANCE_CHECKS;
  const runCheck = options.runCheck ?? defaultRunCheck;
  const exportTree = options.exportTree ?? defaultExportTree;
  // Checked before the long run (including default TMPDIR) as well as right before the exclusive write.
  let outputPath = options.outputPath;
  if (outputPath === undefined) {
    await assertOutsideRepo(repoRoot, join(tmpdir(), "acceptance.json"), tmpdir());
    outputPath = join(await mkdtemp(join(tmpdir(), "stage-acceptance-")), "acceptance.json");
  }
  await assertSafeOutputPath(repoRoot, outputPath);
  const startedAt = new Date().toISOString();
  const revision = await gitHead(repoRoot);
  const startStatus = await gitStatus(repoRoot);

  async function writeReport(report) {
    await assertOutsideRepo(repoRoot, outputPath);
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    return { outputPath, report };
  }

  function rejectReport(reportChecks, reason, finishedAt = new Date().toISOString()) {
    return writeReport({ revision, startedAt, finishedAt, checks: reportChecks, result: "rejected", reason });
  }

  if (startStatus.trim() !== "") return rejectReport(skippedRows(checks), "working tree is dirty");

  const workDir = await mkdtemp(join(tmpdir(), "stage-acceptance-tree-"));
  // Reports are awaited here: a failed write must reject this call, not surface unhandled during the cleanup below.
  try {
    try {
      await exportTree({ repoRoot, destDir: workDir, revision });
    } catch (error) {
      return await rejectReport(skippedRows(checks), `could not export HEAD tree: ${String(error)}`);
    }
    const rows = [];
    for (const check of checks) {
      const start = Date.now();
      let exitCode = null;
      let status = "fail";
      let outputTail;
      try {
        const outcome = await runCheck(check, { cwd: workDir });
        exitCode = outcome?.exitCode ?? 1;
        status = exitCode === 0 ? "pass" : "fail";
        outputTail = outcome?.outputTail;
      } catch {}
      rows.push({
        name: check.name,
        command: [...check.command],
        blocking: true,
        status,
        exitCode,
        durationMs: Date.now() - start,
        ...(outputTail ? { outputTail } : {}),
      });
    }
    const finishedAt = new Date().toISOString();
    if ((await gitHead(repoRoot)) !== revision || (await gitStatus(repoRoot)).trim() !== "") {
      return await rejectReport(rows, "repository changed during the run", finishedAt);
    }
    const failed = rows.some((row) => row.status !== "pass");
    return await writeReport({ revision, startedAt, finishedAt, checks: rows, result: failed ? "fail" : "pass" });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function realpathOrResolve(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const invokedAsScript =
  process.argv[1] !== undefined &&
  realpathOrResolve(process.argv[1]) === realpathOrResolve(fileURLToPath(import.meta.url));
if (invokedAsScript) {
  const outputOption = process.argv[2] ? { outputPath: resolve(process.argv[2]) } : {};
  const { outputPath, report } = await runStageAcceptance(outputOption);
  console.log(outputPath);
  if (report.result !== "pass") process.exitCode = 1;
}
