export const TOKEN_PATTERN: RegExp;
export const MAX_CONFIG_BYTES: number;
export const MAX_RUNTIME_BYTES: number;
export const MAX_PID: number;
export const MAX_SAVED_CONNECTIONS: number;

export interface BoundedFileOptions {
  limit: number;
  message: string;
  requirePrivateMode?: boolean;
}

export interface T3Runtime {
  version: 1;
  origin: string;
  pid: number;
}

export function isT3Token(value: unknown): value is string;
export function parseConfigObject(raw: string, message?: string): Record<string, unknown>;
export function validateLoopbackOrigin(value: unknown): string;
export function validateRuntimePid(value: unknown): number | undefined;
export function parseT3Runtime(value: unknown): T3Runtime;
export function readBoundedRegularFile(path: string, options: BoundedFileOptions): Promise<string>;
export function readPrivateConfigRaw(path: string): Promise<string>;
export function readLocalRuntime(path: string): Promise<T3Runtime>;
