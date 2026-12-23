export function readT3Config(path: string): Promise<Record<string, unknown>>;
export function writeT3Config(path: string, config: Record<string, unknown>): Promise<void>;
