import { run, runChecked, type RunResult } from "./process.ts";
import { waitFor, type WaitOptions } from "./wait.ts";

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
  waitForHealthy: (service: string, options?: Partial<WaitOptions>) => Promise<ComposeContainer>;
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

  const rawHost = chosen.slice(0, lastColon).replace(/^\[|\]$/g, "");
  const port = Number.parseInt(chosen.slice(lastColon + 1), 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port in docker compose port output: "${chosen}"`);
  }

  const host = rawHost === "" || rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "*" ? "127.0.0.1" : rawHost;
  return { host, port };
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

export const createComposeClient = (target: ComposeTarget, options: ComposeClientOptions = {}): ComposeClient => {
  const rootDir = options.rootDir ?? target.cwd;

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

  const ps: ComposeClient["ps"] = async (psOptions = {}) => {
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

  const inspect: ComposeClient["inspect"] = async (service) => {
    const containers = await ps({ services: [service], all: true });
    return containers.find((container) => container.service === service) ?? containers[0] ?? null;
  };

  const port: ComposeClient["port"] = async (service, containerPort, portOptions = {}) => {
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

  const url: ComposeClient["url"] = async (service, containerPort, urlOptions = {}) => {
    const binding = await port(service, containerPort, { index: urlOptions.index });
    const protocol = urlOptions.protocol ?? "http";
    const rawPath = urlOptions.path ?? "";
    const path = rawPath === "" ? "" : rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    return `${protocol}://${binding.host}:${binding.port}${path}`;
  };

  const waitForRunning: ComposeClient["waitForRunning"] = async (service, waitOptions = {}) => {
    const container = await waitFor(
      () => inspect(service),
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
        intervalMs: waitOptions.intervalMs ?? 500,
        signal: waitOptions.signal ?? options.signal,
        describe: `service "${service}" to be running`,
        summarize: summarizeContainer,
      }
    );
    return container!;
  };

  const waitForHealthy: ComposeClient["waitForHealthy"] = async (service, waitOptions = {}) => {
    const container = await waitFor(
      () => inspect(service),
      (current) => {
        if (!current) return false;
        if (current.state === "exited" || current.state === "dead") {
          throw new Error(
            `Service "${service}" terminated while waiting for health (state=${current.state}, exitCode=${current.exitCode}, status=${current.status})`
          );
        }
        if (current.health === "unhealthy") {
          throw new Error(`Service "${service}" became unhealthy (status=${current.status})`);
        }
        if (current.state !== "running") return false;
        // Services without a Docker HEALTHCHECK report empty or "none" health; running counts as ready.
        return current.health === "healthy" || current.health === "" || current.health === "none";
      },
      {
        timeoutMs: waitOptions.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
        intervalMs: waitOptions.intervalMs ?? 500,
        signal: waitOptions.signal ?? options.signal,
        describe: `service "${service}" to become healthy`,
        summarize: summarizeContainer,
      }
    );
    return container!;
  };

  const waitForStopped: ComposeClient["waitForStopped"] = async (service, waitOptions = {}) =>
    waitFor(
      () => inspect(service),
      (current) => current === null || (current.state !== "running" && current.state !== "restarting"),
      {
        timeoutMs: waitOptions.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS,
        intervalMs: waitOptions.intervalMs ?? 250,
        signal: waitOptions.signal ?? options.signal,
        describe: `service "${service}" to stop`,
        summarize: summarizeContainer,
      }
    );

  const waitForExit: ComposeClient["waitForExit"] = async (service, waitOptions = {}) => {
    const container = await waitFor(
      () => inspect(service),
      (current) => current !== null && current.state === "exited",
      {
        timeoutMs: waitOptions.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
        intervalMs: waitOptions.intervalMs ?? 500,
        signal: waitOptions.signal ?? options.signal,
        describe: `service "${service}" to exit`,
        summarize: summarizeContainer,
      }
    );
    return container!;
  };

  const logs: ComposeClient["logs"] = async (service, logsOptions = {}) => {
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

  const waitForLogs: ComposeClient["waitForLogs"] = async (service, patterns, waitOptions = {}) => {
    const required = Array.isArray(patterns) ? patterns : [patterns];
    return waitFor(
      () => logs(service, { tailLines: waitOptions.tailLines ?? 500 }),
      (text) => required.every((pattern) => matchesPattern(text, pattern)),
      {
        timeoutMs: waitOptions.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS,
        intervalMs: waitOptions.intervalMs ?? 500,
        signal: waitOptions.signal ?? options.signal,
        describe: `logs of "${service}" matching ${required.map(String).join(", ")}`,
        summarize: (text) => ({ tail: text.slice(-400) }),
      }
    );
  };

  const waitForHttp: ComposeClient["waitForHttp"] = async (service, containerPort, waitOptions = {}) => {
    const endpoint = await url(service, containerPort, {
      protocol: waitOptions.protocol,
      path: waitOptions.path,
    });
    const checkStatus =
      typeof waitOptions.expectedStatus === "function"
        ? waitOptions.expectedStatus
        : waitOptions.expectedStatus !== undefined
          ? (status: number) => status === waitOptions.expectedStatus
          : (status: number) => status >= 200 && status < 300;

    await waitFor(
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
        intervalMs: waitOptions.intervalMs ?? 500,
        signal: waitOptions.signal ?? options.signal,
        describe: `HTTP ready at ${endpoint}`,
        summarize: (result) => result,
      }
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
        await execCompose(["start", service], { timeoutMs: actionTimeoutMs, ignoreSignal: true });
        if (!(await inspect(service))) {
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
        await execCompose(["unpause", service], { timeoutMs: restoreTimeoutMs, ignoreSignal: true });
        await waitForRunning(service, { timeoutMs: restoreTimeoutMs, signal: undefined });
      } catch (error) {
        await options.onEnvironmentDamaged?.(
          `could not unpause service "${service}" after pauseTemporarily: ${String(error)}`
        );
        throw error;
      }
    };

    try {
      await execCompose(["pause", service], { timeoutMs: actionTimeoutMs });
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
    up: async (upOptions = {}) => {
      const args = ["up", "-d"];
      if (upOptions.build) args.push("--build");
      if (upOptions.forceRecreate) args.push("--force-recreate");
      if (upOptions.noDeps) args.push("--no-deps");
      if (upOptions.wait) args.push("--wait");
      for (const service of upOptions.services ?? []) {
        args.push(service);
      }
      await execCompose(args, {
        profiles: upOptions.profiles,
        timeoutMs: upOptions.timeoutMs ?? DEFAULT_UP_TIMEOUT_MS,
        env: upOptions.env,
      });
    },
    down: async (downOptions = {}) => {
      const args = ["down"];
      if (downOptions.volumes) args.push("--volumes");
      if (downOptions.removeOrphans) args.push("--remove-orphans");
      await execCompose(args, {
        profiles: downOptions.profiles,
        timeoutMs: downOptions.timeoutMs ?? DEFAULT_UP_TIMEOUT_MS,
        ignoreSignal: true,
      });
    },
    ps,
    inspect,
    port,
    url,
    exec: async (service, command, execOptions = {}) => {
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
    },
    run: async (service, command = [], runOptions = {}) => {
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
    },
    logs,
    start: async (services, opts = {}) => {
      await execCompose(["start", ...toServiceList(services)], { timeoutMs: opts.timeoutMs });
    },
    stop: async (services, opts = {}) => {
      await execCompose(["stop", ...toServiceList(services)], { timeoutMs: opts.timeoutMs });
    },
    kill: async (services, opts = {}) => {
      const args = ["kill"];
      if (opts.signal) args.push("--signal", opts.signal);
      args.push(...toServiceList(services));
      await execCompose(args, { timeoutMs: opts.timeoutMs });
    },
    restart: async (services, opts = {}) => {
      await execCompose(["restart", ...toServiceList(services)], { timeoutMs: opts.timeoutMs });
    },
    pause: async (services, opts = {}) => {
      await execCompose(["pause", ...toServiceList(services)], { timeoutMs: opts.timeoutMs });
    },
    unpause: async (services, opts = {}) => {
      await execCompose(["unpause", ...toServiceList(services)], { timeoutMs: opts.timeoutMs });
    },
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
