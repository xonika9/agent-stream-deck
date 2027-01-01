import { createHmac } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { nodeOpenCodeFileAccess } from "./secure-files.js";
import { AuthenticatedOpenCodeClient } from "./client.js";
import { OpenCodeTaskState } from "./state.js";
import type {
  OpenCodeCollectorDependencies as BaseDependencies,
  OpenCodeProcess,
  OpenCodeCollectorSnapshot,
  OpenCodeConnectionSnapshot,
  Connection,
  SshServer,
  RawSession,
} from "./contracts.js";
export type {
  OpenCodeTaskStatus,
  OpenCodeTask,
  OpenCodeConnectionHealth,
  OpenCodeConnectionSnapshot,
  OpenCodeCollectorSnapshot,
  OpenCodeProcess,
} from "./contracts.js";
import {
  REGISTRATION_LIMIT,
  SETTINGS_LIMIT,
  PROCESS_OUTPUT_LIMIT,
  MAX_CONNECTIONS,
  MAX_SESSIONS,
  MAX_ANCESTOR_DEPTH,
  FETCH_TIMEOUT_MS,
  POLL_INTERVAL_MS,
  SSH_EXECUTABLE,
} from "./limits.js";
import { parseRegistration, parseSshServers, parseRemoteRegistration, loopbackAddress } from "./discovery.js";
import { parseActive, parsePending, parseRootSessions, parseSessionEnvelope } from "./session-data.js";
import {
  REMOTE_DISCOVERY_SCRIPT,
  parseSshTarget,
  sshCommonArgs,
  minimalSshEnvironment,
  readProcessOutput,
  drainProcessOutput,
  spawnProcess,
  reserveLoopbackPort,
  waitForLoopbackPort,
  verifyLoopbackListenerPid,
  verifyLoopbackPortOwner,
  terminateProcessGroup,
  sshTunnelArgs,
  reapOrphanedTunnels,
  TUNNEL_FORWARD_PLACEHOLDER,
} from "./ssh.js";
import { mapConcurrent, unavailable } from "./collection-utils.js";

export interface OpenCodeCollectorDependencies extends BaseDependencies {
  verifyTunnelListener?(pid: number, port: number, signal: AbortSignal): Promise<boolean>;
  verifyLocalPortOwner?(port: number, uid: number | undefined, signal?: AbortSignal): Promise<boolean>;
}

type ResolvedDependencies = OpenCodeCollectorDependencies &
  Required<Pick<OpenCodeCollectorDependencies, "verifyTunnelListener" | "verifyLocalPortOwner">>;

const SSH_RETRY_BASE_MS = 5_000;
const SSH_RETRY_MAX_MS = 300_000;

type Environment = {
  connectionId: string;
  generation: number;
  local: boolean;
  connection?: Connection;
  server?: SshServer;
  target?: string;
  client: AuthenticatedOpenCodeClient;
  pending?: Promise<void>;
  sshReserved?: boolean;
  readiness?: AbortController;
  sshFailures: number;
  nextSshAttemptAt: number;
};
type Work = {
  environment: Environment;
  run(): Promise<void>;
  finish(): void;
};
type ConnectionCandidate = {
  rootSessions: RawSession[];
  attentionRoots: Set<string>;
  activeRoots: Set<string>;
  complete: boolean;
};

function defaultDependencies(): ResolvedDependencies {
  const home = homedir();
  return {
    homeDirectory: home,
    stateDirectory: join(process.env.XDG_STATE_HOME ?? join(home, ".local", "state"), "opencode"),
    settingsPath: join(home, "Library", "Application Support", "ai.opencode.desktop", "opencode.settings"),
    currentUid: typeof process.getuid === "function" ? process.getuid() : undefined,
    now: Date.now,
    setInterval,
    clearInterval,
    files: nodeOpenCodeFileAccess,
    fetch,
    spawn: spawnProcess,
    reserveLoopbackPort,
    waitForLoopbackPort,
    verifyTunnelListener: verifyLoopbackListenerPid,
    verifyLocalPortOwner: verifyLoopbackPortOwner,
    terminateProcessGroup,
    reapOrphanedTunnels,
  };
}

export class OpenCodeCollector {
  private readonly secret: Buffer;
  private readonly deps: ResolvedDependencies;
  private readonly state = new OpenCodeTaskState();
  private readonly local = new Map<string, Environment>();
  private readonly remote = new Map<string, Environment>();
  private readonly snapshots = new Map<string, OpenCodeConnectionSnapshot>();
  private readonly children = new Map<OpenCodeProcess, Environment>();
  private readonly terminating = new Map<Promise<void>, number>();
  private readonly listeners = new Set<() => void>();
  private readonly collectionQueue: Work[] = [];
  private readonly discoveryQueue: Work[] = [];
  private collections = 0;
  private discoveries = 0;
  private localReserve = false;
  private interval?: NodeJS.Timeout;
  private running = false;
  private orphansReaped = false;
  private generation = 0;
  private localDiscovery?: Promise<Environment[]>;
  private sshDiscovery?: Promise<Environment[]>;
  private current: OpenCodeCollectorSnapshot = { version: 1, observedAt: 0, connections: [] };

  constructor(options: { identitySecret: string | Uint8Array; dependencies?: Partial<OpenCodeCollectorDependencies> }) {
    this.secret = Buffer.from(options.identitySecret);
    if (this.secret.byteLength < 32) throw new Error("OpenCode identity secret must contain at least 32 bytes.");
    this.deps = { ...defaultDependencies(), ...options.dependencies };
  }

  async start(): Promise<OpenCodeCollectorSnapshot> {
    if (!this.running) {
      this.running = true;
      this.generation++;
      this.current = { version: 1, observedAt: 0, connections: [] };
      this.interval = this.deps.setInterval(() => {
        void this.poll().catch(() => undefined);
      }, POLL_INTERVAL_MS);
      void this.poll().catch(() => undefined);
    }
    return this.current;
  }

  async refresh(): Promise<OpenCodeCollectorSnapshot> {
    if (!this.running) throw new Error("OpenCode collector is not started.");
    await Promise.all(await this.poll());
    return this.current;
  }

  private async poll(): Promise<Promise<void>[]> {
    const generation = this.generation;
    const schedule = async (discovery: Promise<Environment[]>, prerequisite?: Promise<unknown>) => {
      const environments = await discovery;
      if (prerequisite) await prerequisite.catch(() => undefined);
      if (!this.running || generation !== this.generation) return [];
      return environments.map((environment) => this.schedule(environment));
    };
    const local = this.reconcileLocal();
    const work = await Promise.all([schedule(local), schedule(this.reconcileSsh(), local)]);
    if (
      this.running &&
      generation === this.generation &&
      this.local.size === 0 &&
      this.remote.size === 0 &&
      this.current.observedAt === 0
    ) {
      this.publish(this.deps.now());
    }
    return work.flat();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): OpenCodeCollectorSnapshot {
    return this.current;
  }

  acknowledgeTask(connectionId: string, sessionId: string, terminalAt: number): boolean {
    const acknowledged = this.state.acknowledgeTask(this.current, connectionId, sessionId, terminalAt);
    if (!acknowledged) return false;
    this.current = acknowledged;
    for (const snapshot of acknowledged.connections) this.snapshots.set(snapshot.connectionId, snapshot);
    this.notify();
    return true;
  }

  async publishTaskViewed(connectionId: string, sessionId: string): Promise<boolean> {
    const binding = this.state.acknowledgedRevision(connectionId, sessionId);
    const environment = this.local.get(connectionId) ?? this.remote.get(connectionId);
    const connection = environment?.connection;
    const signal = environment?.readiness?.signal;
    if (
      !binding?.acknowledged ||
      binding.idleAt === undefined ||
      !environment ||
      !connection ||
      !this.active(environment) ||
      signal?.aborted ||
      (connection.tunnel && !signal)
    )
      return false;
    try {
      if (environment.local) {
        const { port } = loopbackAddress(connection.endpoint);
        if (!(await this.deps.verifyLocalPortOwner(port, this.deps.currentUid, signal))) return false;
      }
      if (!this.active(environment) || environment.connection !== connection || signal?.aborted) return false;
      return await environment.client.markViewed(connection, sessionId, binding.idleAt, signal);
    } catch {
      return false;
    }
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    const generation = this.generation;
    this.running = false;
    this.generation++;
    if (this.interval) this.deps.clearInterval(this.interval);
    this.interval = undefined;
    const environments = [...this.local.values(), ...this.remote.values()];
    const pending = environments.flatMap((environment) => (environment.pending ? [environment.pending] : []));
    const discoveries = [this.localDiscovery, this.sshDiscovery];
    this.localDiscovery = undefined;
    this.sshDiscovery = undefined;
    this.local.clear();
    this.remote.clear();
    for (const environment of environments) this.retire(environment);
    this.snapshots.clear();
    await this.terminateChildren(generation);
    await Promise.allSettled([...pending, ...discoveries]);
    await this.terminateChildren(generation);
  }

  private active(environment: Environment): boolean {
    return (
      this.running &&
      environment.generation === this.generation &&
      (environment.local ? this.local : this.remote).get(environment.connectionId) === environment
    );
  }

  private admitted(): Environment[] {
    return [...this.local.values(), ...[...this.remote.values()].filter((environment) => environment.connection)].slice(
      0,
      MAX_CONNECTIONS,
    );
  }

  private canStartSsh(environment: Environment): boolean {
    const admitted = this.admitted();
    if (admitted.length >= MAX_CONNECTIONS) return false;
    let connecting = 0;
    for (const candidate of this.remote.values()) {
      if (candidate === environment || candidate.connection || !candidate.sshReserved) continue;
      connecting++;
    }
    return admitted.length + connecting < MAX_CONNECTIONS;
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private publishableIds(): Set<string> {
    const allowed = new Set(this.admitted().map((environment) => environment.connectionId));
    for (const environment of this.remote.values()) if (!environment.connection) allowed.add(environment.connectionId);
    return allowed;
  }

  private publish(now: number): void {
    const allowed = this.publishableIds();
    const connections = [...this.snapshots.values()]
      .filter((snapshot) => allowed.has(snapshot.connectionId))
      .sort((left, right) => left.connectionId.localeCompare(right.connectionId));
    this.current = { version: 1, observedAt: now, connections };
    this.notify();
  }

  private prunePublished(): void {
    const allowed = this.publishableIds();
    if (
      this.current.connections.some(
        (connection) => !allowed.has(connection.connectionId) || !this.snapshots.has(connection.connectionId),
      )
    ) {
      this.publish(this.deps.now());
    }
  }

  private retire(environment: Environment): void {
    environment.connection = undefined;
    environment.readiness?.abort();
    environment.readiness = undefined;
    environment.client.stop();
    for (const queue of [this.collectionQueue, this.discoveryQueue]) {
      for (let index = queue.length - 1; index >= 0; index--) {
        if (queue[index]!.environment !== environment) continue;
        queue.splice(index, 1)[0]!.finish();
      }
    }
    for (const [child, owner] of this.children)
      if (owner === environment) void this.terminateChild(child).catch(() => undefined);
    this.snapshots.delete(environment.connectionId);
  }

  private reconcileLocal(): Promise<Environment[]> {
    if (this.localDiscovery) return this.localDiscovery;
    const generation = this.generation;
    const discovery = this.discoverLocal()
      .then((connections) => {
        if (!this.running || generation !== this.generation) return [];
        const next = new Map<string, Environment>();
        for (const connection of connections) {
          const existing = this.local.get(connection.connectionId);
          if (existing?.connection === connection) next.set(connection.connectionId, existing);
          else {
            if (existing) this.retire(existing);
            next.set(connection.connectionId, {
              connectionId: connection.connectionId,
              generation,
              local: true,
              connection,
              client: new AuthenticatedOpenCodeClient(this.deps),
              sshFailures: 0,
              nextSshAttemptAt: 0,
            });
          }
        }
        for (const environment of this.local.values())
          if (!next.has(environment.connectionId)) this.retire(environment);
        this.local.clear();
        for (const [id, environment] of next) this.local.set(id, environment);
        this.prunePublished();
        return [...next.values()];
      })
      .finally(() => {
        if (this.localDiscovery === discovery) this.localDiscovery = undefined;
      });
    this.localDiscovery = discovery;
    return discovery;
  }

  private reconcileSsh(): Promise<Environment[]> {
    if (this.sshDiscovery) return this.sshDiscovery;
    const generation = this.generation;
    const discovery = (async () => {
      let servers: SshServer[];
      try {
        const bytes = await this.deps.files.readSecure(
          this.deps.settingsPath,
          SETTINGS_LIMIT,
          this.deps.currentUid,
          "owner-write",
        );
        servers = parseSshServers(bytes);
      } catch {
        return generation === this.generation ? [...this.remote.values()] : [];
      }
      if (!this.running || generation !== this.generation) return [];
      const next = new Map<string, Environment>();
      for (const server of servers) {
        const connectionId = this.opaqueId(`ssh\0${server.id}`);
        let target: string;
        try {
          target = JSON.stringify(parseSshTarget(server.target));
        } catch {
          target = server.target;
        }
        const existing = this.remote.get(connectionId);
        if (existing?.target === target) next.set(connectionId, existing);
        else {
          if (existing) this.retire(existing);
          next.set(connectionId, {
            connectionId,
            generation,
            local: false,
            server,
            target,
            client: new AuthenticatedOpenCodeClient(this.deps),
            sshFailures: 0,
            nextSshAttemptAt: 0,
          });
        }
      }
      for (const environment of this.remote.values()) if (!next.has(environment.connectionId)) this.retire(environment);
      this.remote.clear();
      for (const [id, environment] of next) this.remote.set(id, environment);
      this.prunePublished();
      if (!this.orphansReaped) {
        const templates = this.tunnelTemplates(servers);
        if (templates.length > 0) {
          try {
            await this.deps.reapOrphanedTunnels(templates);
            if (this.running && generation === this.generation) this.orphansReaped = true;
          } catch {}
        }
      }
      return this.running && generation === this.generation ? [...next.values()] : [];
    })().finally(() => {
      if (this.sshDiscovery === discovery) this.sshDiscovery = undefined;
    });
    this.sshDiscovery = discovery;
    return discovery;
  }

  private enqueue(environment: Environment, discovery: boolean, run: () => Promise<void>): Promise<void> {
    return new Promise((finish) => {
      (discovery ? this.discoveryQueue : this.collectionQueue).push({ environment, run, finish });
      this.drain();
    });
  }

  private drain(): void {
    while (this.discoveries < 2 && this.discoveryQueue.length > 0) {
      const work = this.discoveryQueue.shift()!;
      if (!this.active(work.environment)) {
        work.finish();
        continue;
      }
      this.discoveries++;
      void work
        .run()
        .catch(() => undefined)
        .finally(() => {
          this.discoveries--;
          work.finish();
          this.drain();
        });
    }
    while (this.collections < 3 && this.collectionQueue.length > 0) {
      const localIndex = this.localReserve ? -1 : this.collectionQueue.findIndex((work) => work.environment.local);
      const reserved = localIndex >= 0;
      const work = this.collectionQueue.splice(reserved ? localIndex : 0, 1)[0]!;
      if (!this.active(work.environment) || !this.admitted().includes(work.environment)) {
        work.finish();
        continue;
      }
      this.collections++;
      if (reserved) this.localReserve = true;
      void work
        .run()
        .catch(() => undefined)
        .finally(() => {
          this.collections--;
          if (reserved) this.localReserve = false;
          work.finish();
          this.drain();
        });
    }
  }

  private schedule(environment: Environment): Promise<void> {
    if (!this.active(environment)) return Promise.resolve();
    if (environment.pending) return environment.pending;
    const needsSsh = !environment.connection && environment.server !== undefined;
    if (needsSsh) {
      if (this.deps.now() < environment.nextSshAttemptAt) return Promise.resolve();
      if (!this.canStartSsh(environment)) return Promise.resolve();
      environment.sshReserved = true;
    }
    const pending = (async () => {
      if (needsSsh) {
        await this.enqueue(environment, true, async () => {
          if (!this.canStartSsh(environment)) return;
          try {
            const connection = await this.openSsh(environment.server!, environment.connectionId, environment);
            if (!connection) return;
            if (!this.active(environment) || !this.canStartSsh(environment)) {
              environment.readiness?.abort();
              environment.readiness = undefined;
              if (connection.tunnel) await this.terminateChild(connection.tunnel);
              return;
            }
            environment.connection = connection;
            environment.sshFailures = 0;
            environment.nextSshAttemptAt = 0;
            const { tunnel } = connection;
            if (tunnel) void tunnel.exited.then(() => void this.invalidateTunnel(environment, connection, tunnel));
          } catch {
            if (!this.active(environment)) return;
            const now = this.deps.now();
            environment.sshFailures++;
            environment.nextSshAttemptAt =
              now + Math.min(SSH_RETRY_MAX_MS, SSH_RETRY_BASE_MS * 2 ** Math.min(environment.sshFailures - 1, 6));
            this.snapshots.set(environment.connectionId, unavailable(environment.connectionId, now));
            this.publish(now);
          }
        });
      }
      const connection = environment.connection;
      if (!connection || !this.active(environment) || !this.admitted().includes(environment)) return;
      await this.enqueue(environment, false, async () => {
        // The tunnel can exit while this work waits in the queue.
        if (environment.connection !== connection) return;
        let candidate: ConnectionCandidate | undefined;
        let health: "unavailable" | "incompatible" = "unavailable";
        try {
          candidate = await this.collectConnection(connection, environment.client, environment.readiness?.signal);
          if (!candidate) health = "incompatible";
        } catch {}
        if (
          !this.active(environment) ||
          environment.connection !== connection ||
          !this.admitted().includes(environment)
        )
          return;
        const now = this.deps.now();
        const snapshot = candidate
          ? this.state.project(
              environment.connectionId,
              candidate.rootSessions,
              candidate.attentionRoots,
              candidate.activeRoots,
              now,
              candidate.complete,
            )
          : { ...unavailable(environment.connectionId, now), health };
        this.state.label([snapshot], now);
        if (!candidate && connection.tunnel) {
          await this.invalidateTunnel(environment, connection, connection.tunnel, snapshot, now);
        } else {
          this.snapshots.set(environment.connectionId, snapshot);
          this.publish(now);
        }
      });
    })().finally(() => {
      if (needsSsh) environment.sshReserved = false;
      if (environment.pending === pending) environment.pending = undefined;
    });
    environment.pending = pending;
    return pending;
  }

  // Another process can bind the freed loopback port, so credentials must never follow a dead tunnel.
  private async invalidateTunnel(
    environment: Environment,
    connection: Connection,
    tunnel: OpenCodeProcess,
    snapshot?: OpenCodeConnectionSnapshot,
    observedAt?: number,
  ): Promise<void> {
    if (environment.connection !== connection) return;
    environment.connection = undefined;
    environment.readiness?.abort();
    environment.readiness = undefined;
    environment.client.stop();
    environment.client = new AuthenticatedOpenCodeClient(this.deps);
    const termination = this.terminateChild(tunnel).catch(() => undefined);
    if (this.active(environment)) {
      const now = observedAt ?? this.deps.now();
      this.snapshots.set(environment.connectionId, snapshot ?? unavailable(environment.connectionId, now));
      this.publish(now);
    }
    await termination;
  }

  private async discoverLocal(): Promise<Connection[]> {
    const names = (await this.deps.files.list(this.deps.stateDirectory))
      .filter((name) => /^service(?:[._-][A-Za-z0-9_-]{1,64})?\.json$/u.test(name))
      .sort()
      .slice(0, MAX_CONNECTIONS);
    const connections: Connection[] = [];
    for (const name of names) {
      try {
        const bytes = await this.deps.files.readSecure(
          join(this.deps.stateDirectory, name),
          REGISTRATION_LIMIT,
          this.deps.currentUid,
        );
        const registration = parseRegistration(bytes);
        if (!registration) continue;
        const connectionId = this.opaqueId(`local\0${registration.id ?? name}`);
        const existing = this.local.get(connectionId)?.connection;
        if (
          existing &&
          !existing.tunnel &&
          existing.endpoint === registration.url &&
          existing.password === registration.password &&
          existing.version === registration.version &&
          existing.pid === registration.pid
        ) {
          connections.push(existing);
          continue;
        }
        connections.push({
          connectionId,
          endpoint: registration.url,
          password: registration.password,
          version: registration.version,
          pid: registration.pid,
        });
      } catch {}
    }
    return [...new Map(connections.map((connection) => [connection.connectionId, connection])).values()];
  }

  private async openSsh(
    server: SshServer,
    connectionId: string,
    environment: Environment,
  ): Promise<Connection | undefined> {
    if (!this.canStartSsh(environment)) return;
    const target = parseSshTarget(server.target);
    const common = sshCommonArgs(target.args);
    const discovery = await this.deps.spawn(SSH_EXECUTABLE, [...common, target.host, "sh -l -s"], {
      env: minimalSshEnvironment(this.deps.homeDirectory),
      detached: true,
    });
    this.children.set(discovery, environment);
    if (!this.active(environment)) {
      await this.terminateChild(discovery);
      throw new Error("stopped");
    }
    try {
      discovery.write(REMOTE_DISCOVERY_SCRIPT);
      discovery.end();
    } catch {
      await this.terminateChild(discovery);
      throw new Error("ssh-discovery-input");
    }
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => reject(new Error("ssh-timeout")), FETCH_TIMEOUT_MS);
    });
    let output: string;
    let code: number | null;
    try {
      [output, , code] = await Promise.race([
        Promise.all([
          readProcessOutput(discovery.stdout, PROCESS_OUTPUT_LIMIT),
          readProcessOutput(discovery.stderr, 16 * 1024),
          discovery.exited,
        ]),
        timeout,
      ]);
    } catch (error) {
      await this.terminateChild(discovery);
      throw error;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      this.children.delete(discovery);
    }
    if (code !== 0) throw new Error("ssh-discovery");
    if (!this.active(environment)) throw new Error("stopped");
    const registration = parseRemoteRegistration(output);
    if (!registration) throw new Error("ssh-registration");
    if (!this.canStartSsh(environment)) return;
    const remote = loopbackAddress(registration.url, true);
    const localPort = await this.deps.reserveLoopbackPort();
    const forward = `127.0.0.1:${localPort}:${remote.host}:${remote.port}`;
    const tunnel = await this.deps.spawn(SSH_EXECUTABLE, sshTunnelArgs(common, forward, target.host), {
      env: minimalSshEnvironment(this.deps.homeDirectory),
      detached: true,
    });
    void drainProcessOutput(tunnel.stdout);
    void drainProcessOutput(tunnel.stderr);
    this.children.set(tunnel, environment);
    if (!this.active(environment)) {
      await this.terminateChild(tunnel);
      throw new Error("stopped");
    }
    const readiness = new AbortController();
    environment.readiness = readiness;
    void tunnel.exited.then(() => readiness.abort());
    let established = false;
    try {
      const ready = await this.deps.waitForLoopbackPort(localPort, FETCH_TIMEOUT_MS, readiness.signal);
      if (!ready || readiness.signal.aborted || !this.active(environment)) throw new Error("ssh-forward");
      if (!(await this.deps.verifyTunnelListener(tunnel.pid, localPort, readiness.signal)))
        throw new Error("ssh-tunnel-listener-mismatch");
      if (readiness.signal.aborted || !this.active(environment)) throw new Error("stopped");
      if (!this.canStartSsh(environment)) {
        readiness.abort();
        await this.terminateChild(tunnel);
        return;
      }
      const endpoint = `http://127.0.0.1:${localPort}`;
      const connection: Connection = {
        connectionId,
        endpoint,
        password: registration.password,
        version: registration.version,
        pid: registration.pid,
        tunnel,
      };
      if (!(await environment.client.verifyIdentity(connection, readiness.signal))) throw new Error("ssh-identity");
      if (readiness.signal.aborted || !this.active(environment)) throw new Error("stopped");
      established = true;
      return connection;
    } catch (error) {
      readiness.abort();
      await this.terminateChild(tunnel);
      throw error;
    } finally {
      if (!established && environment.readiness === readiness) environment.readiness = undefined;
    }
  }

  private async collectConnection(
    connection: Connection,
    client: AuthenticatedOpenCodeClient,
    tunnelSignal?: AbortSignal,
  ): Promise<ConnectionCandidate | undefined> {
    const controller = new AbortController();
    const signal = tunnelSignal ? AbortSignal.any([controller.signal, tunnelSignal]) : controller.signal;
    if (signal.aborted) throw new Error("aborted");
    if (!connection.tunnel) {
      const { port } = loopbackAddress(connection.endpoint);
      if (!(await this.deps.verifyLocalPortOwner(port, this.deps.currentUid, signal)))
        throw new Error("local-listener-owner");
    }
    if (!(await client.verifyIdentity(connection, signal))) return;
    const requests = [
      client.fetchJson(connection, "/api/session/active", undefined, signal),
      client.fetchJson(connection, "/api/permission/request", undefined, signal),
      client.fetchJson(connection, "/api/form", undefined, signal),
      client.fetchJson(connection, "/api/session?parentID=null&order=desc&limit=100", undefined, signal),
    ] as const;
    let results: readonly [unknown, unknown, unknown, unknown];
    try {
      results = await Promise.all(requests);
    } catch (error) {
      controller.abort();
      await Promise.allSettled(requests);
      throw error;
    }
    const [activeRaw, permissionRaw, formRaw, rootsRaw] = results;
    const activeIds = parseActive(activeRaw);
    const attentionIds = [...parsePending(permissionRaw), ...parsePending(formRaw)];
    const rootPage = parseRootSessions(rootsRaw);
    const roots = rootPage.sessions;
    const sessions = new Map(roots.map((session) => [session.id, session]));
    let complete = rootPage.complete;
    const requested = [...new Set([...activeIds, ...attentionIds])];
    const lineages = new Map<string, RawSession[]>();
    const sessionRequests = new Map<string, Promise<RawSession>>();
    await mapConcurrent(
      requested,
      4,
      async (id, ancestorSignal) => {
        const lineage: RawSession[] = [];
        let currentId: string | undefined = id;
        const seen = new Set<string>();
        for (let depth = 0; currentId && depth < MAX_ANCESTOR_DEPTH; depth++) {
          if (ancestorSignal.aborted) throw new Error("aborted");
          if (seen.has(currentId)) throw new Error("session-cycle");
          seen.add(currentId);
          let current = sessions.get(currentId);
          if (!current) {
            if (sessions.size >= MAX_SESSIONS) {
              complete = false;
              break;
            }
            const requestedId: string = currentId;
            let request = sessionRequests.get(requestedId);
            if (!request) {
              request = client
                .fetchJson(connection, `/api/session/${encodeURIComponent(requestedId)}`, undefined, ancestorSignal)
                .then((value) => parseSessionEnvelope(value, requestedId));
              sessionRequests.set(requestedId, request);
            }
            current = await request;
            if (!sessions.has(current.id)) {
              if (sessions.size >= MAX_SESSIONS) {
                complete = false;
                break;
              }
              sessions.set(current.id, current);
            }
          }
          lineage.push(current);
          currentId = current.parentID;
          if (depth === MAX_ANCESTOR_DEPTH - 1 && currentId) complete = false;
        }
        lineages.set(id, lineage);
      },
      signal,
    );
    const attentionRoots = new Set<string>();
    for (const id of attentionIds) {
      const lineage = lineages.get(id);
      const root = lineage?.[lineage.length - 1];
      if (root?.parentID !== undefined) continue;
      if (root) attentionRoots.add(root.id);
    }
    const activeRoots = new Set<string>();
    for (const id of activeIds) {
      const lineage = lineages.get(id);
      const root = lineage?.[lineage.length - 1];
      if (root?.parentID !== undefined) continue;
      if (root) activeRoots.add(root.id);
    }
    const rootSessions = [...sessions.values()].filter((session) => session.parentID === undefined);
    return { rootSessions, attentionRoots, activeRoots, complete };
  }

  private tunnelTemplates(servers: SshServer[]): string[] {
    return servers.flatMap((server) => {
      try {
        const target = parseSshTarget(server.target);
        const args = sshTunnelArgs(sshCommonArgs(target.args), TUNNEL_FORWARD_PLACEHOLDER, target.host);
        return [[SSH_EXECUTABLE, ...args].join(" ")];
      } catch {
        return [];
      }
    });
  }

  private opaqueId(value: string): string {
    return `oc_${createHmac("sha256", this.secret).update(value).digest("base64url")}`;
  }

  private async terminateChild(child: OpenCodeProcess): Promise<void> {
    const owner = this.children.get(child);
    if (!owner) return;
    this.children.delete(child);
    const terminated = this.deps.terminateProcessGroup(child);
    this.terminating.set(terminated, owner.generation);
    try {
      await terminated;
    } finally {
      this.terminating.delete(terminated);
    }
  }

  private async terminateChildren(generation: number): Promise<void> {
    const children = [...this.children.entries()]
      .filter(([, owner]) => owner.generation === generation)
      .map(([child]) => child);
    const started = children.map((child) => this.terminateChild(child));
    const pending = [...this.terminating.entries()]
      .filter(([, owner]) => owner === generation)
      .map(([promise]) => promise);
    await Promise.allSettled([...started, ...pending]);
  }
}
