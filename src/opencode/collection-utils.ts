import type { OpenCodeConnectionSnapshot, OpenCodeTask, OpenCodeTaskStatus } from "./contracts.js";

export function unavailable(connectionId: string, observedAt: number): OpenCodeConnectionSnapshot {
  return { connectionId, health: "unavailable", complete: false, observedAt, tasks: [] };
}

export function taskIdentity(connectionId: string, sessionId: string): string {
  return `${connectionId}\0${sessionId}`;
}

export async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T, signal: AbortSignal) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (signal?.aborted) throw new Error("aborted");
  const results = new Array<R>(values.length);
  const controller = new AbortController();
  const operationSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  let next = 0;
  let failure: { error: unknown } | undefined;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (!failure && !operationSignal.aborted) {
        const index = next++;
        const value = values[index];
        if (value === undefined) return;
        try {
          results[index] = await operation(value, operationSignal);
        } catch (error) {
          if (!failure) {
            failure = { error };
            controller.abort();
          }
          return;
        }
      }
    }),
  );
  if (failure) throw failure.error;
  if (signal?.aborted) throw new Error("aborted");
  return results;
}

export function compareTasks(left: OpenCodeTask, right: OpenCodeTask): number {
  const priority: Record<OpenCodeTaskStatus, number> = { attention: 0, error: 1, complete: 2, working: 3 };
  return priority[left.status] - priority[right.status] || left.sessionId.localeCompare(right.sessionId);
}

export function normalizeTime(value: number, now: number): number {
  return Math.min(value, now);
}
