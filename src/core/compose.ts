import {
  createDockerEngineClient,
  invalidateStackContainerCache,
  isSocketUnavailableError,
  resolveDockerSocketPath,
  type DockerContainerInspectRecord,
  type DockerContainerSummaryRecord,
} from "./docker-engine.ts";
import { CommandCanceledError, CommandTimeoutError, run, runChecked, type RunResult } from "./process.ts";
import { runWithProfiler, type ProfileOperationGroup, type TestProfiler } from "./profile.ts";
import { waitFor, type WaitBackoff, type WaitOptions } from "./wait.ts";

export type ComposeTarget = {
  projectName: string;
  /** Absolute paths to Compose files (user files plus vitecompose's ownership override when managed). */
  composeFiles: readonly string[];
  cwd: string;
  envFile?: string;
};

export type ComposePublisher = {
  url: string;
  targetPort: number;
  publishedPort: number;
  protocol: string;
};

export type ContainerStateName =
  | "created"
  | "running"
  | "paused"
  | "restarting"
  | "removing"
  | "exited"
  | "dead"
  | "unknown";

export type ContainerHealthName = "starting" | "healthy" | "unhealthy" | "none" | "";

export type ComposeContainer = {
  id: string;
  name: string;
  service: string;
  state: ContainerStateName;
  status: string;
  health: ContainerHealthName;
  exitCode: number;
  publishers: ComposePublisher[];
};

export type ComposeContainerSummary = {
  name: string;
  service: string;
  state: ContainerStateName;
  status: string;
  health?: ContainerHealthName;
  exitCode?: number;
};

export type ComposeClientOptions = {
  rootDir?: string;
  signal?: AbortSignal;
  /** Called when an operation damaged shared stack state and could not restore it. */
  onEnvironmentDamaged?: (reason: string) => Promise<void> | void;
  /** Optional profiler to record `compose.*` operation counts and timings. */
  profiler?: TestProfiler;
};

export type ComposeUpOptions = {
  services?: readonly string[];
  profiles?: readonly string[];
  build?: boolean;
  forceRecreate?: boolean;
  noDeps?: boolean;
  wait?: boolean;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
};

export type ComposeDownOptions = {
  volumes?: boolean;
  removeOrphans?: boolean;
  profiles?: readonly string[];
  timeoutMs?: number;
};

export type ComposeExecOptions = {
  user?: string;
  workdir?: string;
  env?: Record<string, string>;
  input?: string | Uint8Array;
  timeoutMs?: number;
  private?: boolean;
};

export type ComposeRunOptions = {
  rm?: boolean;
  noDeps?: boolean;
  user?: string;
  workdir?: string;
  env?: Record<string, string>;
  input?: string | Uint8Array;
  timeoutMs?: number;
  private?: boolean;
};

export type ComposeLogsOptions = {
  tailLines?: number;
  since?: string;
  timestamps?: boolean;
  timeoutMs?: number;
};

export type TemporaryOutage = {
  /** Restores the service early. Safe to call twice. */
  restore: () => Promise<void>;
  [Symbol.asyncDispose]: () => Promise<void>;
};

export type StopTemporarilyOptions = {
  /** Send SIGKILL (`docker compose kill`) instead of graceful `docker compose stop`. */
  kill?: boolean;
  signal?: string;
  /** Wait for the service to come back as `running` or `healthy` on restore. Defaults to `"healthy"`. */
  waitForRestore?: "running" | "healthy" | "none";
  timeoutMs?: number;
  restoreTimeoutMs?: number;
};

export type PauseTemporarilyOptions = {
  timeoutMs?: number;
  restoreTimeoutMs?: number;
};

export type ComposeClient = {
  readonly target: ComposeTarget;
  readonly rootDir: string;
  up: (options?: ComposeUpOptions) => Promise<void>;
  down: (options?: ComposeDownOptions) => Promise<void>;
  ps: (options?: {
    services?: readonly string[];
    all?: boolean;
    profiles?: readonly string[];
  }) => Promise<ComposeContainer[]>;
  inspect: (service: string) => Promise<ComposeContainer | null>;
  port: (
    service: string,
    containerPort: number,
    options?: { protocol?: "tcp" | "udp"; index?: number }
  ) => Promise<{ host: string; port: number }>;
  url: (
    service: string,
    containerPort: number,
    options?: { protocol?: "http" | "https"; path?: string; index?: number }
  ) => Promise<string>;
  exec: (service: string, command: readonly string[], options?: ComposeExecOptions) => Promise<RunResult>;
  run: (service: string, command?: readonly string[], options?: ComposeRunOptions) => Promise<RunResult>;
  logs: (service: string, options?: ComposeLogsOptions) => Promise<string>;
  start: (services: string | readonly string[], options?: { timeoutMs?: number }) => Promise<void>;
  stop: (services: string | readonly string[], options?: { timeoutMs?: number }) => Promise<void>;
  kill: (services: string | readonly string[], options?: { signal?: string; timeoutMs?: number }) => Promise<void>;
  restart: (services: string | readonly string[], options?: { timeoutMs?: number }) => Promise<void>;
  pause: (services: string | readonly string[], options?: { timeoutMs?: number }) => Promise<void>;
  unpause: (services: string | readonly string[], options?: { timeoutMs?: number }) => Promise<void>;
  waitForRunning: (service: string, options?: Partial<WaitOptions>) => Promise<ComposeContainer>;
  waitForHealthy: {
    (service: string, options?: Partial<WaitOptions>): Promise<ComposeContainer>;
    (services: readonly string[], options?: Partial<WaitOptions>): Promise<ComposeContainer[]>;
    (
      services: string | readonly string[],
      options?: Partial<WaitOptions>
    ): Promise<ComposeContainer | ComposeContainer[]>;
  };
  waitForStopped: (service: string, options?: Partial<WaitOptions>) => Promise<ComposeContainer | null>;
  waitForExit: (service: string, options?: Partial<WaitOptions>) => Promise<ComposeContainer>;
  waitForLogs: (
    service: string,
    patterns: string | RegExp | readonly (string | RegExp)[],
    options?: Partial<WaitOptions> & { tailLines?: number }
  ) => Promise<string>;
  waitForHttp: (
    service: string,
    containerPort: number,
    options?: Partial<WaitOptions> & {
      path?: string;
      protocol?: "http" | "https";
      expectedStatus?: number | ((status: number) => boolean);
    }
  ) => Promise<string>;
  stopTemporarily: (service: string, options?: StopTemporarilyOptions) => Promise<TemporaryOutage>;
  pauseTemporarily: (service: string, options?: PauseTemporarilyOptions) => Promise<TemporaryOutage>;
};

const DEFAULT_CMD_TIMEOUT_MS = 60_000;
const DEFAULT_UP_TIMEOUT_MS = 180_000;
const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_WAIT_BACKOFF: WaitBackoff = { initial: 100, max: 500 };
const DEFAULT_STOP_WAIT_BACKOFF: WaitBackoff = { initial: 50, max: 250 };

const KNOWN_STATES = new Set<ContainerStateName>([
  "created",
  "running",
  "paused",
  "restarting",
  "removing",
  "exited",
  "dead",
  "unknown",
]);

const KNOWN_HEALTH = new Set<ContainerHealthName>(["starting", "healthy", "unhealthy", "none", ""]);

const asString = (value: unknown): string => (typeof value === "string" ? value : "");
const asNumber = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

const normalizeState = (raw: unknown): ContainerStateName => {
  const lowered = asString(raw).toLowerCase() as ContainerStateName;
  return KNOWN_STATES.has(lowered) ? lowered : "unknown";
};

const normalizeHealth = (raw: unknown): ContainerHealthName => {
  const lowered = asString(raw).toLowerCase() as ContainerHealthName;
  return KNOWN_HEALTH.has(lowered) ? lowered : "";
};

const parseContainerRecord = (raw: unknown): ComposeContainer | null => {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const id = asString(record.ID ?? record.Id ?? record.id);
  const name = asString(record.Name ?? record.name);
  const service = asString(record.Service ?? record.service);
  if (!id && !name && !service) return null;

  const rawPublishers = Array.isArray(record.Publishers) ? record.Publishers : [];
  const publishers: ComposePublisher[] = rawPublishers
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
    .map((entry) => ({
      url: asString(entry.URL ?? entry.url),
      targetPort: asNumber(entry.TargetPort ?? entry.targetPort),
      publishedPort: asNumber(entry.PublishedPort ?? entry.publishedPort),
      protocol: asString(entry.Protocol ?? entry.protocol) || "tcp",
    }));

  return {
    id,
    name,
    service,
    state: normalizeState(record.State ?? record.state),
    status: asString(record.Status ?? record.status),
    health: normalizeHealth(record.Health ?? record.health),
    exitCode: asNumber(record.ExitCode ?? record.exitCode),
    publishers,
  };
};

/**
 * Parses `docker compose ps --format json`, which emits either NDJSON (one JSON object per line)
 * or a single JSON array depending on the Docker Compose version.
 */
export const parseComposePsJson = (stdout: string): ComposeContainer[] => {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(parseContainerRecord).filter((entry): entry is ComposeContainer => entry !== null);
  }

  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => parseContainerRecord(JSON.parse(line)))
    .filter((entry): entry is ComposeContainer => entry !== null);
};

const normalizeHostAddress = (rawHost: string): string => {
  const cleaned = rawHost.replace(/^\[|\]$/g, "");
  return cleaned === "" || cleaned === "0.0.0.0" || cleaned === "::" || cleaned === "*" ? "127.0.0.1" : cleaned;
};

const parseHealthFromStatus = (status: string): ContainerHealthName => {
  if (status.includes("(healthy)")) return "healthy";
  if (status.includes("(unhealthy)")) return "unhealthy";
  if (status.includes("(health: starting)")) return "starting";
  return "";
};

const parseExitCodeFromStatus = (status: string): number => {
  const match = /^Exited \((-?\d+)\)/i.exec(status);
  if (!match) return 0;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isFinite(parsed) ? parsed : 0;
};

const mapDockerSummaryToContainer = (record: DockerContainerSummaryRecord): ComposeContainer => {
  const status = asString(record.Status);
  const state = normalizeState(record.State);
  return {
    id: record.Id,
    name: (record.Names?.[0] ?? "").replace(/^\//, ""),
    service: record.Labels?.["com.docker.compose.service"] ?? "",
    state,
    status,
    health: parseHealthFromStatus(status),
    exitCode: state === "exited" ? parseExitCodeFromStatus(status) : 0,
    publishers: (record.Ports ?? []).map((entry) => ({
      url: asString(entry.IP),
      targetPort: asNumber(entry.PrivatePort),
      publishedPort: asNumber(entry.PublicPort),
      protocol: asString(entry.Type) || "tcp",
    })),
  };
};

const formatInspectStatus = (state: ContainerStateName, health: ContainerHealthName, exitCode: number): string => {
  if (state === "exited") return `Exited (${exitCode})`;
  if (state === "paused") return "Up (Paused)";
  if (state === "running") {
    return health && health !== "none" ? `Up (${health})` : "Up";
  }
  return state;
};

const mapDockerInspectToContainer = (
  record: DockerContainerInspectRecord,
  fallbackService: string
): ComposeContainer => {
  const state = normalizeState(record.State?.Status);
  const health = normalizeHealth(record.State?.Health?.Status);
  const exitCode = asNumber(record.State?.ExitCode);
  const publishers: ComposePublisher[] = [];

  for (const [portSpec, bindings] of Object.entries(record.NetworkSettings?.Ports ?? {})) {
    const [rawPort, rawProto] = portSpec.split("/");
    const targetPort = Number.parseInt(rawPort ?? "", 10);
    if (!Number.isInteger(targetPort) || targetPort <= 0) continue;
    const protocol = rawProto || "tcp";
    if (Array.isArray(bindings) && bindings.length > 0) {
      for (const binding of bindings) {
        publishers.push({
          url: asString(binding.HostIp),
          targetPort,
          publishedPort: Number.parseInt(asString(binding.HostPort), 10) || 0,
          protocol,
        });
      }
    } else {
      publishers.push({ url: "", targetPort, publishedPort: 0, protocol });
    }
  }

  return {
    id: record.Id,
    name: (record.Name ?? "").replace(/^\//, ""),
    service: record.Config?.Labels?.["com.docker.compose.service"] || fallbackService,
    state,
    status: formatInspectStatus(state, health, exitCode),
    health,
    exitCode,
    publishers,
  };
};

/**
 * Parses `docker compose port <service> <port>` output (for example `0.0.0.0:54321` or `[::]:54321`).
 * Wildcard bind addresses are normalized to `127.0.0.1` so HTTP clients and DB drivers can connect directly.
 */
export const parseComposePort = (stdout: string): { host: string; port: number } => {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    throw new Error("docker compose port returned no host binding");
  }

  // Prefer an IPv4 binding when Compose reports both IPv4 and IPv6 lines.
  const chosen = lines.find((line) => !line.startsWith("[") && !line.startsWith("::")) ?? lines[0]!;
  const lastColon = chosen.lastIndexOf(":");
  if (lastColon < 0) {
    throw new Error(`Unexpected docker compose port output: "${chosen}"`);
  }

  const rawHost = chosen.slice(0, lastColon);
  const port = Number.parseInt(chosen.slice(lastColon + 1), 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port in docker compose port output: "${chosen}"`);
  }

  return { host: normalizeHostAddress(rawHost), port };
};

/** Safe summary for timeout errors and failure evidence — never includes container env vars. */
export const summarizeContainer = (container: ComposeContainer | null): ComposeContainerSummary | null => {
  if (!container) return null;
  return {
    name: container.name,
    service: container.service,
    state: container.state,
    status: container.status,
    ...(container.health ? { health: container.health } : {}),
    ...(container.state === "exited" ? { exitCode: container.exitCode } : {}),
  };
};

export const composeBaseArgs = (target: ComposeTarget, profiles?: readonly string[]): string[] => {
  const args = ["compose", "--project-name", target.projectName];
  for (const file of target.composeFiles) {
    args.push("--file", file);
  }
  if (target.envFile) {
    args.push("--env-file", target.envFile);
  }
  for (const profile of profiles ?? []) {
    args.push("--profile", profile);
  }
  return args;
};

const toServiceList = (services: string | readonly string[]): string[] =>
  typeof services === "string" ? [services] : [...services];

const matchesPattern = (text: string, pattern: string | RegExp): boolean =>
  typeof pattern === "string" ? text.includes(pattern) : pattern.test(text);

const terminalHealthError = (service: string, current: ComposeContainer | null): string | null => {
  if (!current) return null;
  if (current.state === "exited" || current.state === "dead") {
    return `Service "${service}" terminated while waiting for health (state=${current.state}, exitCode=${current.exitCode}, status=${current.status})`;
  }
  if (current.health === "unhealthy") {
    return `Service "${service}" became unhealthy (status=${current.status})`;
  }
  return null;
};

const isContainerHealthy = (current: ComposeContainer | null): boolean => {
  if (!current || current.state !== "running") return false;
  // Services without a Docker HEALTHCHECK report empty or "none" health; running counts as ready.
  return current.health === "healthy" || current.health === "" || current.health === "none";
};

export const createComposeClient = (target: ComposeTarget, options: ComposeClientOptions = {}): ComposeClient => {
  const rootDir = options.rootDir ?? target.cwd;
  const socketPath = resolveDockerSocketPath();
  const engine = socketPath ? createDockerEngineClient(socketPath) : null;
  const profiler = options.profiler;

  const track = async <T>(group: ProfileOperationGroup, fn: () => Promise<T>): Promise<T> => {
    if (!profiler) return fn();
    const startedAt = profiler.now();
    try {
      return await fn();
    } finally {
      profiler.recordOperation(group, profiler.now() - startedAt);
    }
  };

  const withClientProfiler = <T>(fn: () => Promise<T>): Promise<T> => (profiler ? runWithProfiler(profiler, fn) : fn());

  const execCompose = (
    subArgs: readonly string[],
    opts: {
      profiles?: readonly string[];
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
      input?: string | Uint8Array;
      private?: boolean;
      ignoreSignal?: boolean;
    } = {}
  ): Promise<RunResult> =>
    runChecked("docker", [...composeBaseArgs(target, opts.profiles), ...subArgs], {
      cwd: target.cwd,
      env: opts.env,
      input: opts.input,
      private: opts.private,
      timeoutMs: opts.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS,
      signal: opts.ignoreSignal ? undefined : options.signal,
    });

  const psCli: ComposeClient["ps"] = async (psOptions = {}) => {
    const args = ["ps", "--format", "json"];
    if (psOptions.all !== false) {
      args.push("--all");
    }
    for (const service of psOptions.services ?? []) {
      args.push(service);
    }
    const { stdout } = await execCompose(args, { profiles: psOptions.profiles });
    return parseComposePsJson(stdout);
  };

  const psRaw: ComposeClient["ps"] = async (psOptions = {}) => {
    if (engine && (!psOptions.profiles || psOptions.profiles.length === 0)) {
      try {
        const records = await engine.listProjectContainers(target.projectName, {
          all: psOptions.all,
          services: psOptions.services,
          timeoutMs: DEFAULT_CMD_TIMEOUT_MS,
          signal: options.signal,
          commandDescription: "compose ps",
        });
        return records.map(mapDockerSummaryToContainer);
      } catch (error) {
        if (!isSocketUnavailableError(error)) {
          throw error;
        }
      }
    }
    return psCli(psOptions);
  };

  const ps: ComposeClient["ps"] = (psOptions = {}) => track("inspect", () => psRaw(psOptions));

  const inspectRaw: ComposeClient["inspect"] = async (service) => {
    if (engine) {
      try {
        const record = await engine.inspectServiceContainer(target.projectName, service, {
          timeoutMs: DEFAULT_CMD_TIMEOUT_MS,
          signal: options.signal,
          commandDescription: `compose inspect ${service}`,
        });
        return record ? mapDockerInspectToContainer(record, service) : null;
      } catch (error) {
        if (!isSocketUnavailableError(error)) {
          throw error;
        }
      }
    }
    const containers = await psCli({ services: [service], all: true });
    return containers.find((container) => container.service === service) ?? containers[0] ?? null;
  };

  const inspect: ComposeClient["inspect"] = (service) => track("inspect", () => inspectRaw(service));

  const portRaw: ComposeClient["port"] = async (service, containerPort, portOptions = {}) => {
    if (engine && (portOptions.index === undefined || portOptions.index === 1)) {
      try {
        const record = await engine.inspectServiceContainer(target.projectName, service, {
          timeoutMs: DEFAULT_CMD_TIMEOUT_MS,
          signal: options.signal,
          commandDescription: `compose port ${service} ${containerPort}`,
        });
        if (record) {
          const container = mapDockerInspectToContainer(record, service);
          const wantedProtocol = portOptions.protocol ?? "tcp";
          const matches = container.publishers.filter(
            (entry) =>
              entry.targetPort === containerPort && entry.protocol === wantedProtocol && entry.publishedPort > 0
          );
          if (matches.length > 0) {
            const chosen = matches.find((entry) => !entry.url.includes(":")) ?? matches[0]!;
            return { host: normalizeHostAddress(chosen.url), port: chosen.publishedPort };
          }
        }
      } catch (error) {
        if (!isSocketUnavailableError(error)) {
          throw error;
        }
      }
    }
    const args = ["port"];
    if (portOptions.protocol) {
      args.push("--protocol", portOptions.protocol);
    }
    if (portOptions.index !== undefined) {
      args.push("--index", String(portOptions.index));
    }
    args.push(service, String(containerPort));
    const { stdout } = await execCompose(args);
    return parseComposePort(stdout);
  };

  const port: ComposeClient["port"] = (service, containerPort, portOptions = {}) =>
    track("inspect", () => portRaw(service, containerPort, portOptions));

  const urlRaw: ComposeClient["url"] = async (service, containerPort, urlOptions = {}) => {
    const binding = await portRaw(service, containerPort, { index: urlOptions.index });
    const protocol = urlOptions.protocol ?? "http";
    const rawPath = urlOptions.path ?? "";
    const path = rawPath === "" ? "" : rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    return `${protocol}://${binding.host}:${binding.port}${path}`;
  };

  const url: ComposeClient["url"] = (service, containerPort, urlOptions = {}) =>
    track("inspect", () => urlRaw(service, containerPort, urlOptions));

  const waitForRunning: ComposeClient["waitForRunning"] = async (service, waitOptions = {}) => {
    const container = await withClientProfiler(() =>
      waitFor(
        () => inspectRaw(service),
        (current) => {
          if (!current) return false;
          if (current.state === "exited" || current.state === "dead") {
            throw new Error(
              `Service "${service}" terminated while waiting to run (state=${current.state}, exitCode=${current.exitCode}, status=${current.status})`
            );
          }
          return current.state === "running";
        },
        {
          timeoutMs: waitOptions.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
          intervalMs: waitOptions.intervalMs ?? DEFAULT_WAIT_BACKOFF,
          signal: waitOptions.signal ?? options.signal,
          describe: `service "${service}" to be running`,
          summarize: summarizeContainer,
        }
      )
    );
    return container!;
  };

  const waitForSingleHealthy = async (
    service: string,
    waitOptions: Partial<WaitOptions>,
    summarize: (container: ComposeContainer | null) => unknown
  ): Promise<ComposeContainer> => {
    const container = await withClientProfiler(() =>
      waitFor(
        () => inspectRaw(service),
        (current) => {
          const failure = terminalHealthError(service, current);
          if (failure) {
            throw new Error(failure);
          }
          return isContainerHealthy(current);
        },
        {
          timeoutMs: waitOptions.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
          intervalMs: waitOptions.intervalMs ?? DEFAULT_WAIT_BACKOFF,
          signal: waitOptions.signal ?? options.signal,
          describe: `service "${service}" to become healthy`,
          summarize,
        }
      )
    );
    return container!;
  };

  async function waitForHealthy(service: string, waitOptions?: Partial<WaitOptions>): Promise<ComposeContainer>;
  async function waitForHealthy(
    services: readonly string[],
    waitOptions?: Partial<WaitOptions>
  ): Promise<ComposeContainer[]>;
  async function waitForHealthy(
    services: string | readonly string[],
    waitOptions?: Partial<WaitOptions>
  ): Promise<ComposeContainer | ComposeContainer[]>;
  async function waitForHealthy(
    services: string | readonly string[],
    waitOptions: Partial<WaitOptions> = {}
  ): Promise<ComposeContainer | ComposeContainer[]> {
    if (typeof services === "string") {
      return waitForSingleHealthy(services, waitOptions, summarizeContainer);
    }

    const signal = waitOptions.signal ?? options.signal;
    signal?.throwIfAborted();
    if (services.length === 0) {
      return [];
    }

    const uniqueServices = [...new Set(services)];
    if (uniqueServices.length === 1) {
      const only = uniqueServices[0]!;
      const container = await waitForSingleHealthy(only, waitOptions, (current) => ({
        [only]: summarizeContainer(current),
      }));
      return services.map(() => container);
    }

    const states = await withClientProfiler(() =>
      waitFor(
        async () => {
          const containers = await psRaw({ services: uniqueServices, all: true });
          const byService = new Map<string, ComposeContainer | null>();
          for (const service of uniqueServices) {
            byService.set(service, null);
          }
          for (const container of containers) {
            if (byService.has(container.service) && byService.get(container.service) === null) {
              byService.set(container.service, container);
            }
          }
          return byService;
        },
        (currentStates) => {
          const failures: string[] = [];
          let allHealthy = true;
          for (const service of uniqueServices) {
            const current = currentStates.get(service) ?? null;
            const failure = terminalHealthError(service, current);
            if (failure) {
              failures.push(failure);
            } else if (!isContainerHealthy(current)) {
              allHealthy = false;
            }
          }
          if (failures.length > 0) {
            throw new Error(failures.join("; "));
          }
          return allHealthy;
        },
        {
          timeoutMs: waitOptions.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
          intervalMs: waitOptions.intervalMs ?? DEFAULT_WAIT_BACKOFF,
          signal,
          describe: `services ${uniqueServices.map((service) => `"${service}"`).join(", ")} to become healthy`,
          summarize: (currentStates) => {
            const notHealthy: Record<string, ComposeContainerSummary | null> = {};
            for (const service of uniqueServices) {
              const current = currentStates.get(service) ?? null;
              if (!isContainerHealthy(current)) {
                notHealthy[service] = summarizeContainer(current);
              }
            }
            return notHealthy;
          },
        }
      )
    );

    return services.map((service) => states.get(service)!);
  }

  const waitForStopped: ComposeClient["waitForStopped"] = async (service, waitOptions = {}) =>
    withClientProfiler(() =>
      waitFor(
        () => inspectRaw(service),
        (current) => current === null || (current.state !== "running" && current.state !== "restarting"),
        {
          timeoutMs: waitOptions.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS,
          intervalMs: waitOptions.intervalMs ?? DEFAULT_STOP_WAIT_BACKOFF,
          signal: waitOptions.signal ?? options.signal,
          describe: `service "${service}" to stop`,
          summarize: summarizeContainer,
        }
      )
    );

  const waitForExit: ComposeClient["waitForExit"] = async (service, waitOptions = {}) => {
    const container = await withClientProfiler(() =>
      waitFor(
        () => inspectRaw(service),
        (current) => current !== null && current.state === "exited",
        {
          timeoutMs: waitOptions.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
          intervalMs: waitOptions.intervalMs ?? DEFAULT_WAIT_BACKOFF,
          signal: waitOptions.signal ?? options.signal,
          describe: `service "${service}" to exit`,
          summarize: summarizeContainer,
        }
      )
    );
    return container!;
  };

  const logsRaw: ComposeClient["logs"] = async (service, logsOptions = {}) => {
    if (engine) {
      try {
        const text = await engine.getServiceLogs(target.projectName, service, {
          tailLines: logsOptions.tailLines,
          since: logsOptions.since,
          timestamps: logsOptions.timestamps,
          timeoutMs: logsOptions.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS,
          signal: options.signal,
          commandDescription: `compose logs ${service}`,
        });
        if (text !== null) {
          return text;
        }
      } catch (error) {
        if (!isSocketUnavailableError(error)) {
          throw error;
        }
      }
    }
    const args = ["logs", "--no-color", "--no-log-prefix"];
    if (logsOptions.tailLines !== undefined) {
      args.push("--tail", String(logsOptions.tailLines));
    }
    if (logsOptions.since) {
      args.push("--since", logsOptions.since);
    }
    if (logsOptions.timestamps) {
      args.push("--timestamps");
    }
    args.push(service);
    const { stdout, stderr } = await execCompose(args, { timeoutMs: logsOptions.timeoutMs });
    return [stdout, stderr].filter((part) => part.length > 0).join("\n");
  };

  const logs: ComposeClient["logs"] = (service, logsOptions = {}) => track("logs", () => logsRaw(service, logsOptions));

  const waitForLogs: ComposeClient["waitForLogs"] = async (service, patterns, waitOptions = {}) => {
    const required = Array.isArray(patterns) ? patterns : [patterns];
    return withClientProfiler(() =>
      waitFor(
        () => logsRaw(service, { tailLines: waitOptions.tailLines ?? 500 }),
        (text) => required.every((pattern) => matchesPattern(text, pattern)),
        {
          timeoutMs: waitOptions.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS,
          intervalMs: waitOptions.intervalMs ?? DEFAULT_WAIT_BACKOFF,
          signal: waitOptions.signal ?? options.signal,
          describe: `logs of "${service}" matching ${required.map(String).join(", ")}`,
          summarize: (text) => ({ tail: text.slice(-400) }),
        }
      )
    );
  };

  const waitForHttp: ComposeClient["waitForHttp"] = async (service, containerPort, waitOptions = {}) => {
    const endpoint = await urlRaw(service, containerPort, {
      protocol: waitOptions.protocol,
      path: waitOptions.path,
    });
    const checkStatus =
      typeof waitOptions.expectedStatus === "function"
        ? waitOptions.expectedStatus
        : waitOptions.expectedStatus !== undefined
          ? (status: number) => status === waitOptions.expectedStatus
          : (status: number) => status >= 200 && status < 300;

    await withClientProfiler(() =>
      waitFor(
        async () => {
          try {
            const response = await fetch(endpoint, { signal: waitOptions.signal ?? options.signal });
            return { ok: checkStatus(response.status), status: response.status };
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        },
        (result) => result.ok,
        {
          timeoutMs: waitOptions.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
          intervalMs: waitOptions.intervalMs ?? DEFAULT_WAIT_BACKOFF,
          signal: waitOptions.signal ?? options.signal,
          describe: `HTTP ready at ${endpoint}`,
          summarize: (result) => result,
        }
      )
    );
    return endpoint;
  };

  const stopTemporarily: ComposeClient["stopTemporarily"] = async (service, outageOptions = {}) => {
    const actionTimeoutMs = outageOptions.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
    const restoreTimeoutMs = outageOptions.restoreTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const waitMode = outageOptions.waitForRestore ?? "healthy";

    let restored = false;
    const restore = async (): Promise<void> => {
      if (restored) return;
      restored = true;
      try {
        await track("lifecycle", async () => {
          try {
            await execCompose(["start", service], { timeoutMs: actionTimeoutMs, ignoreSignal: true });
          } finally {
            invalidateStackContainerCache(target.projectName, [service]);
          }
        });
        if (!(await inspectRaw(service))) {
          throw new Error(`Service "${service}" has no container to start`);
        }
        if (waitMode === "healthy") {
          await waitForHealthy(service, { timeoutMs: restoreTimeoutMs, signal: undefined });
        } else if (waitMode === "running") {
          await waitForRunning(service, { timeoutMs: restoreTimeoutMs, signal: undefined });
        }
      } catch (error) {
        await options.onEnvironmentDamaged?.(
          `could not restore service "${service}" after stopTemporarily: ${String(error)}`
        );
        throw error;
      }
    };

    try {
      await track("lifecycle", async () => {
        try {
          if (outageOptions.kill) {
            const args = ["kill"];
            if (outageOptions.signal) {
              args.push("--signal", outageOptions.signal);
            }
            args.push(service);
            await execCompose(args, { timeoutMs: actionTimeoutMs });
          } else {
            await execCompose(["stop", service], { timeoutMs: actionTimeoutMs });
          }
        } finally {
          invalidateStackContainerCache(target.projectName, [service]);
        }
      });
      await waitForStopped(service, { timeoutMs: actionTimeoutMs });
    } catch (error) {
      await restore().catch(() => {});
      throw error;
    }

    return {
      restore,
      [Symbol.asyncDispose]: restore,
    };
  };

  const pauseTemporarily: ComposeClient["pauseTemporarily"] = async (service, outageOptions = {}) => {
    const actionTimeoutMs = outageOptions.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
    const restoreTimeoutMs = outageOptions.restoreTimeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;

    let restored = false;
    const restore = async (): Promise<void> => {
      if (restored) return;
      restored = true;
      try {
        await track("lifecycle", () =>
          execCompose(["unpause", service], { timeoutMs: restoreTimeoutMs, ignoreSignal: true })
        );
        await waitForRunning(service, { timeoutMs: restoreTimeoutMs, signal: undefined });
      } catch (error) {
        await options.onEnvironmentDamaged?.(
          `could not unpause service "${service}" after pauseTemporarily: ${String(error)}`
        );
        throw error;
      }
    };

    try {
      await track("lifecycle", () => execCompose(["pause", service], { timeoutMs: actionTimeoutMs }));
    } catch (error) {
      await restore().catch(() => {});
      throw error;
    }

    return {
      restore,
      [Symbol.asyncDispose]: restore,
    };
  };

  return {
    target,
    rootDir,
    up: (upOptions = {}) =>
      track("lifecycle", async () => {
        const args = ["up", "-d"];
        if (upOptions.build) args.push("--build");
        if (upOptions.forceRecreate) args.push("--force-recreate");
        if (upOptions.noDeps) args.push("--no-deps");
        if (upOptions.wait) args.push("--wait");
        for (const service of upOptions.services ?? []) {
          args.push(service);
        }
        try {
          await execCompose(args, {
            profiles: upOptions.profiles,
            timeoutMs: upOptions.timeoutMs ?? DEFAULT_UP_TIMEOUT_MS,
            env: upOptions.env,
          });
        } finally {
          invalidateStackContainerCache(target.projectName);
        }
      }),
    down: (downOptions = {}) =>
      track("lifecycle", async () => {
        const args = ["down"];
        if (downOptions.volumes) args.push("--volumes");
        if (downOptions.removeOrphans) args.push("--remove-orphans");
        try {
          await execCompose(args, {
            profiles: downOptions.profiles,
            timeoutMs: downOptions.timeoutMs ?? DEFAULT_UP_TIMEOUT_MS,
            ignoreSignal: true,
          });
        } finally {
          invalidateStackContainerCache(target.projectName);
        }
      }),
    ps,
    inspect,
    port,
    url,
    exec: (service, command, execOptions = {}) =>
      track("exec", async () => {
        if (engine && command.length > 0) {
          try {
            const result = await engine.execInService(target.projectName, service, command, {
              user: execOptions.user,
              workdir: execOptions.workdir,
              env: execOptions.env,
              input: execOptions.input,
              timeoutMs: execOptions.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS,
              signal: options.signal,
              private: execOptions.private,
              commandDescription: `compose exec ${service} ${command.join(" ")}`,
            });
            if (result !== null) {
              return result;
            }
          } catch (error) {
            if (error instanceof CommandCanceledError || error instanceof CommandTimeoutError) {
              throw error;
            }
            // Only fall back to CLI on transport unavailability; pre-start HTTP 400/404/409 already
            // return `null` from `execInService`, while post-start errors must not re-run the command.
            if (!isSocketUnavailableError(error)) {
              throw error;
            }
          }
        }
        const args = ["exec", "-T"];
        if (execOptions.user) args.push("--user", execOptions.user);
        if (execOptions.workdir) args.push("--workdir", execOptions.workdir);
        for (const [key, value] of Object.entries(execOptions.env ?? {})) {
          args.push("--env", `${key}=${value}`);
        }
        args.push(service, ...command);
        return run("docker", [...composeBaseArgs(target), ...args], {
          cwd: target.cwd,
          input: execOptions.input,
          private: execOptions.private,
          timeoutMs: execOptions.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS,
          signal: options.signal,
        });
      }),
    run: (service, command = [], runOptions = {}) =>
      track("run", async () => {
        const args = ["run", "-T"];
        if (runOptions.rm !== false) args.push("--rm");
        if (runOptions.noDeps) args.push("--no-deps");
        if (runOptions.user) args.push("--user", runOptions.user);
        if (runOptions.workdir) args.push("--workdir", runOptions.workdir);
        for (const [key, value] of Object.entries(runOptions.env ?? {})) {
          args.push("--env", `${key}=${value}`);
        }
        args.push(service, ...command);
        return run("docker", [...composeBaseArgs(target), ...args], {
          cwd: target.cwd,
          input: runOptions.input,
          private: runOptions.private,
          timeoutMs: runOptions.timeoutMs ?? DEFAULT_UP_TIMEOUT_MS,
          signal: options.signal,
        });
      }),
    logs,
    start: (services, opts = {}) =>
      track("lifecycle", async () => {
        const list = toServiceList(services);
        try {
          await execCompose(["start", ...list], { timeoutMs: opts.timeoutMs });
        } finally {
          invalidateStackContainerCache(target.projectName, list);
        }
      }),
    stop: (services, opts = {}) =>
      track("lifecycle", async () => {
        const list = toServiceList(services);
        try {
          await execCompose(["stop", ...list], { timeoutMs: opts.timeoutMs });
        } finally {
          invalidateStackContainerCache(target.projectName, list);
        }
      }),
    kill: (services, opts = {}) =>
      track("lifecycle", async () => {
        const list = toServiceList(services);
        const args = ["kill"];
        if (opts.signal) args.push("--signal", opts.signal);
        args.push(...list);
        try {
          await execCompose(args, { timeoutMs: opts.timeoutMs });
        } finally {
          invalidateStackContainerCache(target.projectName, list);
        }
      }),
    restart: (services, opts = {}) =>
      track("lifecycle", async () => {
        const list = toServiceList(services);
        try {
          await execCompose(["restart", ...list], { timeoutMs: opts.timeoutMs });
        } finally {
          invalidateStackContainerCache(target.projectName, list);
        }
      }),
    pause: (services, opts = {}) =>
      track("lifecycle", async () => {
        await execCompose(["pause", ...toServiceList(services)], { timeoutMs: opts.timeoutMs });
      }),
    unpause: (services, opts = {}) =>
      track("lifecycle", async () => {
        await execCompose(["unpause", ...toServiceList(services)], { timeoutMs: opts.timeoutMs });
      }),
    waitForRunning,
    waitForHealthy,
    waitForStopped,
    waitForExit,
    waitForLogs,
    waitForHttp,
    stopTemporarily,
    pauseTemporarily,
  };
};
