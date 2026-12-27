export interface T3ConfigLockOptions {
  timeoutMs?: number;
}

export function t3StateRoot(): string;
export function withT3ConfigLock<T>(update: () => Promise<T>, options?: T3ConfigLockOptions): Promise<T>;
