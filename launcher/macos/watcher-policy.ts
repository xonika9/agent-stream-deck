type WatcherObservation = {
  now: number;
  generation: string | null;
  bridgeHealthy: boolean;
};

type WatcherAction =
  | { type: "preserve-initial-session" }
  | { type: "reuse-bridge" }
  | { type: "wait"; reason: string }
  | { type: "restart-for-recovery"; generation: string; reason: string };

export type WatcherPolicyState = {
  initialized: boolean;
  startupGraceUntil: number;
  lastGeneration: string | null;
  suppressedInitialGeneration: string | null;
  stoppedSince: number | null;
  hadHealthyBridge: boolean;
  recoveryPendingUntil: number;
  recoveryCooldownUntil: number;
  unbridgedGeneration: string | null;
  unbridgedSince: number | null;
  recoveryAttempts: string[];
};

const DEFAULT_STARTUP_GRACE_MS = 30_000;
const DEFAULT_UNBRIDGED_STABLE_MS = 10_000;
const DEFAULT_RECOVERY_STARTUP_MS = 30_000;
const DEFAULT_RECOVERY_COOLDOWN_MS = 10 * 60_000;

function recoveryReason(
  generationChanged: boolean,
  observedStoppedInterval: boolean,
  hadHealthyBridge: boolean,
): string {
  if (generationChanged) return "main-process-generation-changed";
  if (observedStoppedInterval) return "normal-launch-after-stopped-interval";
  if (hadHealthyBridge) return "previous-healthy-bridge-missing";
  return "normal-launch-after-startup-grace";
}

export function createWatcherPolicyState(now = Date.now()): WatcherPolicyState {
  return {
    initialized: false,
    startupGraceUntil: now + DEFAULT_STARTUP_GRACE_MS,
    lastGeneration: null,
    suppressedInitialGeneration: null,
    stoppedSince: null,
    hadHealthyBridge: false,
    recoveryPendingUntil: 0,
    recoveryCooldownUntil: 0,
    unbridgedGeneration: null,
    unbridgedSince: null,
    recoveryAttempts: [],
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function optionalGeneration(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function finiteNonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function normalizeRecoveryAttempts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).slice(-16);
}

export function resumeWatcherPolicyState(stored: unknown, now = Date.now()): WatcherPolicyState {
  if (!isPlainObject(stored)) return createWatcherPolicyState(now);
  const recoveryPendingUntil = finiteNonNegativeNumber(stored.recoveryPendingUntil);
  return {
    initialized: typeof stored.initialized === "boolean" ? stored.initialized : false,
    startupGraceUntil: now + DEFAULT_STARTUP_GRACE_MS,
    lastGeneration: optionalGeneration(stored.lastGeneration),
    suppressedInitialGeneration: optionalGeneration(stored.suppressedInitialGeneration),
    stoppedSince: null,
    hadHealthyBridge: typeof stored.hadHealthyBridge === "boolean" ? stored.hadHealthyBridge : false,
    recoveryPendingUntil: Math.max(recoveryPendingUntil, now + DEFAULT_STARTUP_GRACE_MS),
    recoveryCooldownUntil: finiteNonNegativeNumber(stored.recoveryCooldownUntil),
    unbridgedGeneration: null,
    unbridgedSince: null,
    recoveryAttempts: normalizeRecoveryAttempts(stored.recoveryAttempts),
  };
}

export function evaluateWatcherPolicy(
  state: WatcherPolicyState,
  observation: WatcherObservation,
): { state: WatcherPolicyState; action: WatcherAction } {
  const next: WatcherPolicyState = {
    ...state,
    recoveryAttempts: [...state.recoveryAttempts],
  };
  const { now, generation, bridgeHealthy } = observation;

  if (!state.initialized) {
    next.initialized = true;
    next.lastGeneration = generation;
    if (generation != null) {
      next.stoppedSince = null;
      if (bridgeHealthy) {
        next.hadHealthyBridge = true;
        return { state: next, action: { type: "reuse-bridge" } };
      }
      next.suppressedInitialGeneration = generation;
      return { state: next, action: { type: "preserve-initial-session" } };
    }
    next.stoppedSince = now;
    return { state: next, action: { type: "wait", reason: "launch-agent-startup-grace" } };
  }

  if (generation == null) {
    if (next.stoppedSince == null) next.stoppedSince = now;
    next.lastGeneration = null;
    next.suppressedInitialGeneration = null;
    next.unbridgedGeneration = null;
    next.unbridgedSince = null;
    return { state: next, action: { type: "wait", reason: "codex-not-running" } };
  }

  const previousGeneration = next.lastGeneration;
  const observedStoppedInterval = next.stoppedSince != null;
  const generationChanged = previousGeneration != null && previousGeneration !== generation;
  next.lastGeneration = generation;
  next.stoppedSince = null;

  if (bridgeHealthy) {
    next.hadHealthyBridge = true;
    next.recoveryPendingUntil = 0;
    next.suppressedInitialGeneration = null;
    next.unbridgedGeneration = null;
    next.unbridgedSince = null;
    return { state: next, action: { type: "reuse-bridge" } };
  }

  if (next.unbridgedGeneration !== generation) {
    next.unbridgedGeneration = generation;
    next.unbridgedSince = now;
  }

  if (now < next.recoveryPendingUntil) {
    return { state: next, action: { type: "wait", reason: "bridge-startup-pending" } };
  }

  if (
    previousGeneration == null &&
    next.suppressedInitialGeneration == null &&
    !next.hadHealthyBridge &&
    now < next.startupGraceUntil
  ) {
    next.suppressedInitialGeneration = generation;
    return { state: next, action: { type: "preserve-initial-session" } };
  }

  if (now < next.startupGraceUntil && (generationChanged || observedStoppedInterval)) {
    return { state: next, action: { type: "wait", reason: "launch-agent-startup-grace" } };
  }

  if (generation === next.suppressedInitialGeneration && !generationChanged && !observedStoppedInterval) {
    return { state: next, action: { type: "preserve-initial-session" } };
  }

  if (now < next.recoveryCooldownUntil) {
    return { state: next, action: { type: "wait", reason: "automatic-recovery-circuit-open" } };
  }

  if (next.recoveryAttempts.includes(generation)) {
    return { state: next, action: { type: "wait", reason: "recovery-already-attempted-for-generation" } };
  }

  if (next.unbridgedSince == null || now - next.unbridgedSince < DEFAULT_UNBRIDGED_STABLE_MS) {
    return { state: next, action: { type: "wait", reason: "confirm-stable-unbridged-generation" } };
  }

  const shouldRecover =
    generationChanged || observedStoppedInterval || next.hadHealthyBridge || now >= next.startupGraceUntil;
  if (!shouldRecover) {
    return { state: next, action: { type: "wait", reason: "launch-agent-startup-grace" } };
  }

  next.recoveryAttempts = [...next.recoveryAttempts.slice(-15), generation];
  next.recoveryPendingUntil = now + DEFAULT_RECOVERY_STARTUP_MS;
  next.recoveryCooldownUntil = now + DEFAULT_RECOVERY_COOLDOWN_MS;
  next.unbridgedGeneration = null;
  next.unbridgedSince = null;
  const reason = recoveryReason(generationChanged, observedStoppedInterval, next.hadHealthyBridge);
  return { state: next, action: { type: "restart-for-recovery", generation, reason } };
}
