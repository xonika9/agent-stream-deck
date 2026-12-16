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

export function stageReleaseDirectory(options: StageReleaseOptions): Promise<string>;
export function validateReleaseVersions(releaseRoot: string, requestedVersion?: string | null): Promise<string>;
