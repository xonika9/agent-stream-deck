import { fetchDiscoveryJson, isDebugPort, validateDebuggerSocketUrl } from "./discovery-response.js";
import { buildModuleDiscoveryExpression } from "./module-discovery.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, win32 } from "node:path";
import WebSocket from "ws";
import { agentDeckStateRoot } from "../runtime/paths.js";
import { OFFICIAL_KEYCAP_IDS, type OfficialKeycapId } from "./keycaps.js";
import {
  buildEnsureThreadActivatedExpression,
  CODEX_DEVICE_STATE,
  SNAPSHOT_EXPRESSION,
  selectCodexAppTarget,
} from "./renderer-expressions.js";
import { CodexSessionOwnershipIndex } from "./session-ownership.js";
import type { MicroActionSlot, MicroDirection, MicroSnapshot, ReasoningAdjustment } from "#agents";

export { buildEnsureThreadActivatedExpression };

type DebugTarget = {
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
};

type CodexDebugTarget = DebugTarget & { webSocketDebuggerUrl: string };
type DebugDiscovery = { port: number; target: CodexDebugTarget };

export function selectCodexMainTarget(targets: DebugTarget[]): DebugTarget | undefined {
  return selectCodexAppTarget(targets);
}

type CdpResponse = {
  id?: number;
  result?: {
    result?: { value?: unknown; description?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  error?: { message?: string };
};

export type AgentDispatchPlan =
  | { kind: "native"; slot: number; threadKey: string }
  | { kind: "direct"; slot: number; threadKey: string };

export function nativeActionKey(slot: MicroActionSlot): string {
  return slot === "ACT10_ACT11" ? "ACT10" : slot;
}

export function resolveAgentDispatch(
  snapshot: MicroSnapshot,
  requestedSlot: number,
  expectedThreadKey?: string,
): AgentDispatchPlan {
  const requested = snapshot.slots.find((item) => item.id === requestedSlot);
  const threadKey = expectedThreadKey ?? requested?.threadKey ?? null;
  if (!threadKey) throw new Error("The selected Codex task has no stable thread identity.");
  const current = snapshot.slots.find((item) => item.threadKey === threadKey);
  return current && snapshot.agentSource !== "pinned"
    ? { kind: "native", slot: current.id, threadKey }
    : { kind: "direct", slot: requestedSlot, threadKey };
}

function execFileText(
  file: string,
  args: string[],
  options: { timeout: number; signal: AbortSignal; windowsHide?: boolean; maxBuffer?: number },
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout) => (error ? reject(error) : resolve({ stdout: String(stdout) })));
  });
}

function windowsPowerShellPath(): string {
  return win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

const REASONING_ENCODER_KEYS: Record<ReasoningAdjustment, "ENC_CW" | "ENC_CC"> = {
  decrease: "ENC_CW",
  increase: "ENC_CC",
};

const SOCKET_CLOSE_TIMEOUT_MS = 500;
const WINDOWS_PROCESS_SCAN_INTERVAL_MS = 15_000;
const MAC_PS_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const STATE_FILE_MAX_BYTES = 64 * 1024;

/** The last failed Windows process scan; each one costs a PowerShell launch. */
type WindowsScanCache = { failure?: { at: number; error: Error } };

export class CodexMicroRendererBridge {
  private socket?: WebSocket;
  private nextId = 0;
  private pending = new Map<
    number,
    { resolve: (value: CdpResponse) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private connecting?: Promise<void>;
  private connectionAbort?: AbortController;
  private generation = 0;
  private lastSnapshot?: MicroSnapshot;
  private readonly agentPresses = new WeakMap<AbortSignal, AgentDispatchPlan>();
  private sessionOwnership = new CodexSessionOwnershipIndex();
  private readonly evaluationNamespace = randomUUID();
  private readonly windowsScan: WindowsScanCache = {};

  constructor(private readonly log: (message: string) => void) {}

  async refresh(): Promise<MicroSnapshot> {
    const generation = this.generation;
    try {
      await this.ensureConnected();
      this.checkGeneration(generation);
      const nativeSnapshot = await this.evaluate<MicroSnapshot>(SNAPSHOT_EXPRESSION);
      this.checkGeneration(generation);
      const snapshot = await this.sessionOwnership.annotate(nativeSnapshot);
      this.checkGeneration(generation);
      this.lastSnapshot = snapshot;
      return snapshot;
    } catch (error) {
      if (generation === this.generation) this.disconnect();
      throw error;
    }
  }

  async sendAgent(slot: number, act: 0 | 1, expectedThreadKey?: string, signal?: AbortSignal): Promise<void> {
    const generation = this.generation;
    if (!Number.isInteger(slot) || slot < 0 || slot > 5) throw new Error(`Ungültiger Micro-Agent-Slot: ${slot}`);
    if (act === 0 && signal) {
      const pressed = this.agentPresses.get(signal);
      this.agentPresses.delete(signal);
      if (pressed?.kind !== "native" || signal.aborted) return;
      await this.dispatch("codex-micro-hid-event", {
        event: { key: `AG0${pressed.slot}`, act: 0, slot: pressed.slot, threadKey: pressed.threadKey },
      });
      return;
    }
    const snapshot = act === 1 ? await this.refresh() : (this.lastSnapshot ?? (await this.refresh()));
    this.checkGeneration(generation);
    if (signal?.aborted) return;
    const plan = resolveAgentDispatch(snapshot, slot, expectedThreadKey);
    if (plan.kind === "native") {
      if (plan.slot !== slot) {
        this.log(`Agent slot ${slot + 1} changed before dispatch; using current native slot ${plan.slot + 1}.`);
      }
      if (act === 1 && signal) this.agentPresses.set(signal, plan);
      await this.dispatch("codex-micro-hid-event", {
        event: { key: `AG0${plan.slot}`, act, slot: plan.slot, threadKey: plan.threadKey },
      });
      this.checkGeneration(generation);
      if (act === 0) return;
    } else {
      if (act === 0) return;
      this.log(`Selecting Codex task for Micro slot ${plan.slot + 1} by its exact native thread identity.`);
      await this.dispatch("codex-micro-hid-event", {
        event: { key: `AG0${plan.slot}`, act: 1, slot: plan.slot, threadKey: plan.threadKey },
      });
      this.checkGeneration(generation);
      this.sessionOwnership.markOpened(plan.threadKey, trustedConversationIdFor(snapshot, plan.threadKey));
      return;
    }
    await this.ensureThreadActivated(plan.threadKey);
    this.checkGeneration(generation);
    this.sessionOwnership.markOpened(plan.threadKey, trustedConversationIdFor(snapshot, plan.threadKey));
  }

  private async ensureThreadActivated(threadKey: string): Promise<void> {
    const generation = this.generation;
    let result: "active" | "opened" | "missing" | "failed";
    try {
      result = await this.evaluate<"active" | "opened" | "missing" | "failed">(
        buildEnsureThreadActivatedExpression(threadKey),
      );
      this.checkGeneration(generation);
    } catch (error) {
      if (generation === this.generation) this.disconnect();
      throw error;
    }
    if (result === "active" || result === "opened") return;
    if (result === "missing") {
      throw new Error(
        "The exact Codex task is not present in this host's loaded sidebar. Open or pin it once in Codex, then retry.",
      );
    }
    throw new Error("Codex received the task selection but did not activate the requested thread.");
  }

  async sendAction(slot: MicroActionSlot, act: 0 | 1): Promise<void> {
    const key = nativeActionKey(slot);
    await this.dispatch("codex-micro-hid-event", { event: { key, act, slot: null, threadKey: null } });
  }

  async sendJoystick(direction: MicroDirection, distance: 0 | 1): Promise<void> {
    const angle: Record<MicroDirection, number> = { up: 0.75, right: 0, down: 0.25, left: 0.5 };
    await this.dispatch("codex-micro-joystick-event", { event: { angle: angle[direction], distance } });
  }

  async sendEncoder(act: 0 | 1): Promise<void> {
    await this.dispatch("codex-micro-hid-event", { event: { key: "ENC", act, slot: null, threadKey: null } });
  }

  async adjustReasoning(direction: ReasoningAdjustment): Promise<void> {
    await this.dispatch("codex-micro-hid-event", {
      event: { key: REASONING_ENCODER_KEYS[direction], act: 2, slot: null, threadKey: null },
    });
  }

  async runKeycap(keycapId: OfficialKeycapId): Promise<void> {
    const generation = this.generation;
    if (!OFFICIAL_KEYCAP_IDS.includes(keycapId)) throw new Error(`Unknown Codex Micro keycap: ${keycapId}`);
    if (keycapId === "MIC") {
      await this.sendAction("ACT10_ACT11", 1);
      this.checkGeneration(generation);
      await this.sendAction("ACT10_ACT11", 0);
      return;
    }
    await this.ensureConnected();
    this.checkGeneration(generation);
    const expression = `(async () => {
      const urls = await ${buildModuleDiscoveryExpression(false)};
      const moduleUrl = (prefix) => urls.find((value) => value.includes('/assets/' + prefix));
      const layoutUrl = moduleUrl('codex-micro-layout-');
      const commandsUrl = moduleUrl('run-command-');
      const bridgeUrl = moduleUrl('codex-micro-bridge-');
      const vscodeUrl = moduleUrl('vscode-api-');
      if (!layoutUrl) throw new Error('Codex Micro keycap registry is unavailable.');
      const layout = await import(layoutUrl);
      const keycapGetter = Object.values(layout).find((candidate) => {
        if (typeof candidate !== 'function') return false;
        try { return candidate('FAST')?.id === 'FAST'; } catch { return false; }
      });
      if (typeof keycapGetter !== 'function') throw new Error('Codex Micro keycap registry changed.');
      const keycap = keycapGetter(${JSON.stringify(keycapId)});
      const action = keycap?.action;
      if (!action) throw new Error('The selected Codex Micro keycap has no action.');

      if (action.type === 'command') {
        let commandRunner = null;
        if (commandsUrl) {
          const commands = await import(commandsUrl);
          if (typeof commands.i === 'function') commandRunner = commands.i;
        }
        if (!commandRunner && bridgeUrl) {
          const bridgeSource = await (await fetch(bridgeUrl)).text();
          const runnerMatch = bridgeSource.match(/([A-Za-z_$][\\w$]*)\\(\\s*[A-Za-z_$][\\w$]*\\??\\.command\\s*,["'\\x60]codex_micro_hid["'\\x60]\\)/);
          const runnerLocal = runnerMatch?.[1];
          const importPattern = /import\\s*\\{([^}]*)\\}\\s*from\\s*["']([^"']+)["']/g;
          let importMatch;
          while (runnerLocal && (importMatch = importPattern.exec(bridgeSource))) {
            for (const specifier of importMatch[1].split(',')) {
              const parts = specifier.trim().split(/\\s+as\\s+/);
              const exportName = parts[0];
              const localName = parts[1] ?? parts[0];
              if (localName !== runnerLocal) continue;
              const namespace = await import(new URL(importMatch[2], bridgeUrl).href);
              if (typeof namespace[exportName] === 'function') commandRunner = namespace[exportName];
              break;
            }
            if (commandRunner) break;
          }
        }
        if (typeof commandRunner !== 'function') throw new Error('Codex command runner is unavailable.');
        const handled = commandRunner(action.command, 'codex_micro_hid');
        if (!handled) throw new Error('This Codex command is not active in the current view.');
        return true;
      }

      if (!vscodeUrl) throw new Error('Codex VS Code event module is unavailable for this keycap.');
      const vscode = await import(vscodeUrl);
      const bus = [vscode.g, vscode.m, ...Object.values(vscode)].find((candidate) => candidate && typeof candidate === 'object' && (typeof candidate.dispatchHostMessage === 'function' || typeof candidate.dispatchMessage === 'function'));
      if (!bus) throw new Error('Codex VS Code event bus was not found.');
      if (action.type === 'external-url' && typeof bus.dispatchMessage === 'function') {
        bus.dispatchMessage('open-in-browser', { url: action.url, source: 'manual', initiator: 'open_in_browser_bridge' });
        return true;
      }
      if (action.type === 'composer-text' && typeof bus.dispatchHostMessage === 'function') {
        bus.dispatchHostMessage({ type: 'codex-micro-insert-composer-text', text: action.text });
        return true;
      }
      throw new Error('This Codex Micro keycap action is not supported as a standalone key.');
    })()`;
    try {
      await this.evaluate(expression);
      this.checkGeneration(generation);
    } catch (error) {
      if (generation === this.generation) this.disconnect();
      throw error;
    }
  }

  close(): void {
    this.generation++;
    this.connectionAbort?.abort();
    this.connectionAbort = undefined;
    this.connecting = undefined;
    this.lastSnapshot = undefined;
    this.windowsScan.failure = undefined;
    this.sessionOwnership = this.sessionOwnership.fork();
    this.disconnect();
  }

  private checkGeneration(generation: number): void {
    if (generation !== this.generation) throw new Error("Codex bridge generation was retired.");
  }

  private async dispatch(type: string, payload: object): Promise<void> {
    const generation = this.generation;
    await this.ensureConnected();
    this.checkGeneration(generation);
    const message = { type, ...payload };
    const expression = `(async () => {
      const urls = await ${buildModuleDiscoveryExpression(false)};
      let bus = null;
      for (const url of urls) {
        try {
          const namespace = await import(url);
          bus = Object.values(namespace).find((candidate) => candidate && typeof candidate === 'object' && candidate.handlers instanceof Map && (typeof candidate.dispatchHostMessage === 'function' || typeof candidate.dispatchMessage === 'function'));
          if (bus) break;
        } catch {}
      }
      if (!bus) throw new Error('Codex VS Code event bus was not found.');
      const dispatch = bus.dispatchHostMessage ?? bus.dispatchMessage;
      if ((bus.handlers.get(${JSON.stringify(type)})?.size ?? 0) === 0) {
        dispatch.call(bus, ${JSON.stringify(CODEX_DEVICE_STATE)});
      }
      const deadline = Date.now() + 1200;
      while ((bus.handlers.get(${JSON.stringify(type)})?.size ?? 0) === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if ((bus.handlers.get(${JSON.stringify(type)})?.size ?? 0) === 0) throw new Error('Codex Micro input handler is not active.');
      dispatch.call(bus, ${JSON.stringify(message)});
      return true;
    })()`;
    try {
      await this.evaluate(expression);
      this.checkGeneration(generation);
    } catch (error) {
      if (generation === this.generation) this.disconnect();
      throw error;
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) return;
    if (this.connecting) return this.connecting;
    const abort = new AbortController();
    const pending = this.connect(this.generation, abort.signal);
    this.connectionAbort = abort;
    this.connecting = pending;
    try {
      await pending;
    } finally {
      if (this.connecting === pending) this.connecting = undefined;
      if (this.connectionAbort === abort) this.connectionAbort = undefined;
    }
  }

  private async connect(generation: number, signal: AbortSignal): Promise<void> {
    const { port, target } = await discoverDebugPort(signal, this.windowsScan);
    this.checkGeneration(generation);
    const socket = new WebSocket(validateDebuggerSocketUrl(target.webSocketDebuggerUrl, port));
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeListener("open", opened);
        socket.removeListener("error", failed);
        socket.removeListener("close", closed);
        signal.removeEventListener("abort", aborted);
      };
      const opened = () => {
        cleanup();
        resolve();
      };
      const failed = (error: Error) => {
        cleanup();
        // ws emits an error when terminating a CONNECTING handshake.
        socket.once("error", () => undefined);
        socket.terminate();
        reject(error);
      };
      const closed = () => failed(new Error("Codex closed the bridge during connection."));
      const aborted = () => failed(new Error("Codex bridge generation was retired."));
      const timer = setTimeout(() => failed(new Error("Zeitüberschreitung beim Verbinden mit Codex.")), 3000);
      socket.once("open", opened);
      socket.once("error", failed);
      socket.once("close", closed);
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) aborted();
    });
    if (generation !== this.generation) {
      socket.terminate();
      this.checkGeneration(generation);
    }
    socket.on("message", (raw) => this.handleMessage(String(raw)));
    socket.on("close", () => this.disconnect(socket));
    socket.on("error", () => this.disconnect(socket));
    this.socket = socket;
    this.log(`Native Codex-Micro-Brücke verbunden (Port ${port}).`);
  }

  private evaluate<T = unknown>(expression: string): Promise<T> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error("Codex-Micro-Brücke ist nicht verbunden."));
    const generation = this.generation;
    const id = ++this.nextId;
    // CDP may garbage-collect an awaited Runtime.evaluate promise while a
    // renderer handler or dynamic import is still pending. Keep the exact
    // promise reachable from the renderer until after our own timeout.
    const retainedExpression = retainEvaluationPromise(expression, `${this.evaluationNamespace}-${id}`);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Codex-Runtime-Antwort hat zu lange gedauert."));
      }, 5000);
      const fail = (error: unknown) => {
        if (this.pending.get(id)?.timer !== timer) return;
        this.pending.delete(id);
        clearTimeout(timer);
        if (this.generation === generation && this.socket === socket) this.disconnect(socket);
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      this.pending.set(id, {
        timer,
        reject,
        resolve: (message) => {
          if (message.error) return reject(new Error(message.error.message ?? "Unbekannter CDP-Fehler."));
          const result = message.result;
          if (result?.exceptionDetails)
            return reject(
              new Error(
                result.exceptionDetails.exception?.description ??
                  result.exceptionDetails.text ??
                  "Codex-Auswertung fehlgeschlagen.",
              ),
            );
          resolve(result?.result?.value as T);
        },
      });
      try {
        socket.send(
          JSON.stringify({
            id,
            method: "Runtime.evaluate",
            params: { expression: retainedExpression, awaitPromise: true, returnByValue: true },
          }),
          (error) => {
            if (error) fail(error);
          },
        );
      } catch (error) {
        fail(error);
      }
    });
  }

  private handleMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const message = parsed as CdpResponse;
    if (typeof message.id !== "number" || !Number.isSafeInteger(message.id)) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    pending.resolve(message);
  }

  private disconnect(expected?: WebSocket): void {
    if (expected && this.socket !== expected) return;
    const socket = this.socket;
    this.socket = undefined;
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      if (socket.readyState === WebSocket.OPEN) {
        const timer = setTimeout(() => socket.terminate(), SOCKET_CLOSE_TIMEOUT_MS);
        timer.unref();
        socket.once("close", () => clearTimeout(timer));
        try {
          socket.close();
        } catch {
          clearTimeout(timer);
          socket.terminate();
        }
      } else {
        socket.terminate();
      }
    }
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error("Codex-Micro-Brücke wurde getrennt."));
    }
    this.pending.clear();
  }
}

export class CodexNotRunningError extends Error {
  constructor() {
    super("Codex is not running.");
    this.name = "CodexNotRunningError";
  }
}

export function localBridgeFailureReason(error: unknown): "codex-not-running" | "local-bridge-unavailable" {
  return error instanceof CodexNotRunningError ? "codex-not-running" : "local-bridge-unavailable";
}

export function macCodexExecutablePathFromWatcherState(state: string): string | null | undefined {
  try {
    const lastGeneration = (JSON.parse(state) as { lastGeneration?: unknown }).lastGeneration;
    if (lastGeneration === null) return null;
    if (typeof lastGeneration !== "string") return undefined;
    const pathOffset = lastGeneration.lastIndexOf(":/");
    const executablePath = pathOffset === -1 ? "" : lastGeneration.slice(pathOffset + 1);
    return executablePath.startsWith("/") ? executablePath : undefined;
  } catch {
    return undefined;
  }
}

export function hasMacCodexExecutable(commands: Iterable<string>, executablePath: string): boolean {
  for (const line of commands) {
    const command = line.trimStart();
    const exactExecutable =
      command.startsWith(executablePath) &&
      (command.length === executablePath.length || /\s/.test(command[executablePath.length] ?? ""));
    if (exactExecutable) return true;
  }
  return false;
}

export function hasLoopbackDebugAddress(command: string): boolean {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let tokenStarted = false;
  for (const character of command) {
    if (quote) {
      if (character === quote) quote = null;
      else current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (tokenStarted) {
        args.push(current);
        current = "";
        tokenStarted = false;
      }
      continue;
    }
    current += character;
    tokenStarted = true;
  }
  if (tokenStarted) args.push(current);
  let hasLoopback = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    let value: string | undefined;
    if (argument === "--remote-debugging-address") {
      value = args[index + 1];
      index++;
    } else if (argument.startsWith("--remote-debugging-address=")) {
      value = argument.slice("--remote-debugging-address=".length);
    } else {
      continue;
    }
    if (value !== "127.0.0.1") return false;
    hasLoopback = true;
  }
  return hasLoopback;
}

type DebugProbeOutcome = { target?: CodexDebugTarget; error?: unknown };

async function probeCodexDebugPort(port: number, signal: AbortSignal): Promise<DebugProbeOutcome> {
  try {
    if (!(await isDebugPort(port, signal))) {
      signal?.throwIfAborted();
      return {};
    }
    const targets = await fetchDiscoveryJson<unknown>(`http://127.0.0.1:${port}/json/list`, signal);
    if (!Array.isArray(targets)) return {};
    const candidates: DebugTarget[] = [];
    for (const candidate of targets) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      const target = candidate as Partial<DebugTarget>;
      if (typeof target.type !== "string" || typeof target.url !== "string") continue;
      if (typeof target.webSocketDebuggerUrl === "string") {
        try {
          validateDebuggerSocketUrl(target.webSocketDebuggerUrl, port);
        } catch {
          continue;
        }
      }
      candidates.push({
        type: target.type,
        url: target.url,
        ...(typeof target.webSocketDebuggerUrl === "string"
          ? { webSocketDebuggerUrl: target.webSocketDebuggerUrl }
          : {}),
      });
    }
    const target = selectCodexMainTarget(candidates);
    return target?.webSocketDebuggerUrl
      ? { target: { ...target, webSocketDebuggerUrl: target.webSocketDebuggerUrl } }
      : {};
  } catch (error) {
    signal?.throwIfAborted();
    return { error };
  }
}

export function retainEvaluationPromise(expression: string, id: string | number): string {
  const key = `codex-deck-${id}`;
  return `(() => {
    const store = globalThis.__codexDeckPendingEvaluations ??= new Map();
    const pending = Promise.resolve((${expression}));
    store.set(${JSON.stringify(key)}, pending);
    setTimeout(() => store.delete(${JSON.stringify(key)}), 10000);
    return pending;
  })()`;
}

function trustedConversationIdFor(snapshot: MicroSnapshot, threadKey: string): string | null | undefined {
  const candidate = snapshot.activeCatalog?.candidates.find((item) => item.threadKey === threadKey);
  return candidate ? candidate.conversationId || null : undefined;
}

function validPort(value: number): number | null {
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
}

function extractDebugPort(command: string): number | null {
  const match = command.match(/(?:^|\s)--remote-debugging-port(?:=|\s+)(\d+)(?=\s|$)/);
  return match ? validPort(Number.parseInt(match[1]!, 10)) : null;
}

async function discoverDebugPort(signal: AbortSignal, windowsScan: WindowsScanCache): Promise<DebugDiscovery> {
  let lastProbeError: unknown;
  const probe = async (port: number): Promise<CodexDebugTarget | undefined> => {
    const outcome = await probeCodexDebugPort(port, signal);
    if (outcome.target) return outcome.target;
    if (outcome.error !== undefined) lastProbeError = outcome.error;
    return undefined;
  };
  const fromFile = await readPortFile();
  if (fromFile) {
    const target = await probe(fromFile);
    if (target) {
      windowsScan.failure = undefined;
      return { port: fromFile, target };
    }
  }
  signal.throwIfAborted();
  if (process.platform === "darwin") {
    const executablePath = await readMacCodexExecutablePath();
    signal.throwIfAborted();
    if (executablePath === null) throw new CodexNotRunningError();
    if (executablePath === undefined) throw lastProbeError ?? new Error("Codex launcher state is unavailable.");
    const { stdout } = await execFileText("/bin/ps", ["-ww", "-axo", "command="], {
      timeout: 4000,
      maxBuffer: MAC_PS_MAX_BUFFER_BYTES,
      signal,
    });
    const commands = stdout.split("\n");
    if (!hasMacCodexExecutable(commands, executablePath)) throw new CodexNotRunningError();
    for (const line of commands) {
      if (!hasMacCodexExecutable([line], executablePath) || !hasLoopbackDebugAddress(line)) continue;
      const port = extractDebugPort(line);
      if (port !== null) {
        const target = await probe(port);
        if (target) return { port, target };
      }
    }
    throw lastProbeError ?? new Error("Codex wurde nicht über den macOS-Micro-Aktivierungsstarter geöffnet.");
  }
  if (process.platform !== "win32")
    throw lastProbeError ?? new Error("Die native Codex-Micro-Brücke wird auf dieser Plattform nicht unterstützt.");

  const recent = windowsScan.failure;
  if (recent && Date.now() - recent.at < WINDOWS_PROCESS_SCAN_INTERVAL_MS) throw recent.error;
  try {
    const discovered = await scanWindowsDebugPort(signal, probe);
    windowsScan.failure = undefined;
    return discovered;
  } catch (error) {
    signal.throwIfAborted();
    const failure =
      error instanceof CodexNotRunningError
        ? error
        : lastProbeError !== undefined
          ? lastProbeError instanceof Error
            ? lastProbeError
            : new Error(String(lastProbeError))
          : error instanceof Error
            ? error
            : new Error(String(error));
    windowsScan.failure = { at: Date.now(), error: failure };
    throw failure;
  }
}

async function scanWindowsDebugPort(
  signal: AbortSignal,
  probe: (port: number) => Promise<CodexDebugTarget | undefined>,
): Promise<DebugDiscovery> {
  const command =
    "$processes = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'ChatGPT.exe' -and $_.CommandLine -notmatch '--type=' }); if ($processes.Count -eq 0) { '__CODEX_DECK_NOT_RUNNING__' } else { $processes | Where-Object { $_.CommandLine -match '--remote-debugging-port=(\\d+)' -and $_.CommandLine -match '(?:^|\\s)--remote-debugging-address(?:=|\\s+)127\\.0\\.0\\.1(?:\\s|$)' -and $_.CommandLine -notmatch '(?:^|\\s)--remote-debugging-address(?:=|\\s+)(?!127\\.0\\.0\\.1(?:\\s|$))' } | ForEach-Object { $_.CommandLine } }";
  const { stdout } = await execFileText(
    windowsPowerShellPath(),
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      windowsHide: true,
      timeout: 4000,
      signal,
    },
  );
  if (stdout.includes("__CODEX_DECK_NOT_RUNNING__")) throw new CodexNotRunningError();
  for (const line of stdout.split(/\r?\n/)) {
    if (!hasLoopbackDebugAddress(line)) continue;
    const port = extractDebugPort(line);
    if (port !== null) {
      const target = await probe(port);
      if (target) return { port, target };
    }
  }
  throw new Error("Codex wurde nicht über den Micro-Aktivierungsstarter geöffnet.");
}

async function readBoundedStateFile(path: string, maxBytes = STATE_FILE_MAX_BYTES): Promise<string | undefined> {
  const entry = await lstat(path);
  if (entry.isSymbolicLink() || !entry.isFile() || entry.size > maxBytes) return undefined;
  const noFollow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
  const nonBlocking = "O_NONBLOCK" in constants ? constants.O_NONBLOCK : 0;
  const handle = await open(path, constants.O_RDONLY | noFollow | nonBlocking);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes || stat.dev !== entry.dev || stat.ino !== entry.ino) return undefined;
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) return undefined;
    return buffer.subarray(0, total).toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readPortFile(): Promise<number | null> {
  try {
    const content = await readBoundedStateFile(join(agentDeckStateRoot(), "codex-micro-bridge.json"));
    if (content === undefined) return null;
    const data = JSON.parse(content) as { port?: unknown };
    return validPort(Number(data.port));
  } catch {
    return null;
  }
}

async function readMacCodexExecutablePath(): Promise<string | null | undefined> {
  try {
    const content = await readBoundedStateFile(join(agentDeckStateRoot(), "watcher-state.json"));
    if (content === undefined) return undefined;
    return macCodexExecutablePathFromWatcherState(content);
  } catch {
    return undefined;
  }
}
