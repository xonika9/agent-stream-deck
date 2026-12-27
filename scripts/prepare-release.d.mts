import type { StdioOptions } from "node:child_process";

export interface StageReleaseOptions {
  destination: string;
  pluginSource: string;
  pluginName: string;
  windowsArchiveName: string;
  macArchiveName: string;
  suppliedMacArchive?: string | null;
  packageWindows: (outputPath: string) => void | Promise<void>;
  packageMac: (outputPath: string) => boolean | Promise<boolean>;
  finalize?: (output: string, options?: { stdio?: StdioOptions }) => Promise<void>;
  rename?: (from: string, to: string) => Promise<void>;
  warn?: (message: string) => void;
}

export interface ReleaseOptions {
  version: string | null;
  macArchive: string | null;
  nextVersion: boolean;
}

export interface RunPrepareReleaseOptions {
  argv?: string[];
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  root?: string;
  outputsRoot?: string;
  run?: (command: string, args: string[], options?: Record<string, unknown>) => unknown;
  capture?: (command: string, args: string[], options?: Record<string, unknown>) => string;
  stage?: (options: StageReleaseOptions) => Promise<string>;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

export type RunPrepareReleaseResult =
  | { kind: "next-version"; version: string }
  | { kind: "release"; version: string; output: string };

export function parseArguments(argv: string[], env?: Record<string, string | undefined>): ReleaseOptions;
export function stageReleaseDirectory(options: StageReleaseOptions): Promise<string>;
export function validateReleaseVersions(releaseRoot: string, requestedVersion?: string | null): Promise<string>;
export function runPrepareRelease(options?: RunPrepareReleaseOptions): Promise<RunPrepareReleaseResult>;
