import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import { homedir as osHomedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { CommandCanceledError, CommandTimeoutError, type RunResult } from "./process.ts";

export type DockerSocketResolveOptions = {
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  platform?: NodeJS.Platform;
};

export type DockerContainerPublisher = {
  url: string;
  targetPort: number;
  publishedPort: number;
  protocol: string;
};

export type DockerContainerSummaryRecord = {
  Id: string;
  Names?: string[];
  Labels?: Record<string, string>;
  State?: string;
  Status?: string;
  Ports?: Array<{
    IP?: string;
    PrivatePort: number;
    PublicPort?: number;
    Type?: string;
  }>;
};

export type DockerContainerInspectRecord = {
  Id: string;
  Name?: string;
  State?: {
    Status?: string;
    ExitCode?: number;
    Health?: {
      Status?: string;
    };
  };
  Config?: {
    Tty?: boolean;
    Labels?: Record<string, string>;
  };
  NetworkSettings?: {
    Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
  };
};

export type DockerRequestOptions = {
  timeoutMs: number;
  /** Original overall timeout reported in timeout errors when a multi-step call tracks a shared deadline. */
  reportTimeoutMs?: number;
  signal?: AbortSignal;
  commandDescription: string;
  private?: boolean;
};

export type DockerExecOptions = DockerRequestOptions & {
  user?: string;
  workdir?: string;
  env?: Record<string, string>;
  input?: string | Uint8Array;
};

export type DockerLogsOptions = DockerRequestOptions & {
  tailLines?: number;
  since?: string;
  timestamps?: boolean;
};

export type DemuxedStreams = {
  stdout: Buffer;
  stderr: Buffer;
  combined: Buffer;
};

type CachedContainerEntry = {
  id: string;
  tty?: boolean;
  /** True when more than one non-oneoff container exists for this service (scaled service). */
  multipleReplicas?: boolean;
};

const DEFAULT_UNIX_SOCKET = "/var/run/docker.sock";
const EXEC_INSPECT_POLL_MS = 10;

const SOCKET_UNAVAILABLE_CODES = new Set(["ENOENT", "EACCES", "ECONNREFUSED", "EPERM", "ENOTSOCK", "ENOTDIR"]);

export class DockerSocketUnavailableError extends Error {
  override name = "DockerSocketUnavailableError";
  constructor(socketPath: string, cause: unknown) {
    super(`Docker Engine socket unavailable at ${socketPath}`, { cause });
  }
}

export class DockerHttpError extends Error {
  override name = "DockerHttpError";
  readonly statusCode: number;
  readonly responseBody: string;
  constructor(method: string, path: string, statusCode: number, responseBody: string) {
    super(
      `Docker Engine API ${method} ${path} failed with HTTP ${statusCode}: ${extractDockerErrorMessage(responseBody)}`
    );
    this.statusCode = statusCode;
    this.responseBody = responseBody;
  }
}

const extractDockerErrorMessage = (body: string): string => {
  const trimmed = body.trim();
  if (!trimmed) return "(empty response)";
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown };
    if (typeof parsed?.message === "string" && parsed.message.trim()) {
      return parsed.message.trim();
    }
  } catch {
    // Non-JSON error body; use raw text.
  }
  return trimmed;
};

const isErrnoError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string";

export const isSocketUnavailableError = (error: unknown): boolean => {
  if (error instanceof DockerSocketUnavailableError) return true;
  if (isErrnoError(error) && error.code && SOCKET_UNAVAILABLE_CODES.has(error.code)) {
    return true;
  }
  return false;
};

const parseUnixSocketUrl = (raw: string): string | null => {
  if (!raw.startsWith("unix://")) return null;
  const socketPath = raw.slice("unix://".length);
  return socketPath.length > 0 ? socketPath : null;
};

const readJsonFileSync = (filePath: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/**
 * Resolves the local Docker Engine Unix socket path following Docker CLI precedence:
 * 1. `DOCKER_HOST` (only `unix://...` is eligible; remote `tcp://`/`ssh://`/etc. returns `null`)
 * 2. `DOCKER_CONTEXT` or `currentContext` in `$DOCKER_CONFIG/config.json` (defaults to `~/.docker/config.json`)
 * 3. Default `/var/run/docker.sock` on non-Windows platforms.
 *
 * Returns `null` whenever the target is remote, non-Unix, or cannot be resolved cleanly,
 * signaling callers to fall back to the `docker compose` CLI.
 */
export const resolveDockerSocketPath = (options: DockerSocketResolveOptions = {}): string | null => {
  const env = options.env ?? process.env;
  const dockerHost = env.DOCKER_HOST?.trim();
  if (dockerHost) {
    return parseUnixSocketUrl(dockerHost);
  }

  const configDir = env.DOCKER_CONFIG?.trim() || join(options.homedir ?? osHomedir(), ".docker");
  let contextName = env.DOCKER_CONTEXT?.trim() || "";
  if (!contextName) {
    const config = readJsonFileSync(join(configDir, "config.json"));
    if (typeof config?.currentContext === "string") {
      contextName = config.currentContext.trim();
    }
  }

  if (!contextName || contextName === "default") {
    return (options.platform ?? process.platform) === "win32" ? null : DEFAULT_UNIX_SOCKET;
  }

  const contextHash = createHash("sha256").update(contextName).digest("hex");
  const meta = readJsonFileSync(join(configDir, "contexts", "meta", contextHash, "meta.json"));
  const endpoints = meta?.Endpoints as Record<string, { Host?: unknown }> | undefined;
  const endpointHost = endpoints?.docker?.Host;
  if (typeof endpointHost !== "string") {
    return null;
  }
  return parseUnixSocketUrl(endpointHost.trim());
};

/**
 * Stateful demultiplexer for Docker Engine's multiplexed stream framing:
 * 8-byte header `[streamType, 0, 0, 0, sizeBE32]` followed by `size` payload bytes.
 * Stream type `1` is stdout, `2` is stderr.
 */
export const createDockerStreamDemuxer = () => {
  let pending: Buffer = Buffer.alloc(0);
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const combinedChunks: Buffer[] = [];

  const push = (chunk: Buffer): void => {
    if (chunk.length === 0) return;
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);

    let offset = 0;
    while (pending.length - offset >= 8) {
      const streamType = pending[offset]!;
      const payloadLength = pending.readUInt32BE(offset + 4);
      if (pending.length - offset < 8 + payloadLength) {
        break;
      }
      if (payloadLength > 0) {
        const payload = Buffer.from(pending.subarray(offset + 8, offset + 8 + payloadLength));
        if (streamType === 1) {
          stdoutChunks.push(payload);
          combinedChunks.push(payload);
        } else if (streamType === 2) {
          stderrChunks.push(payload);
          combinedChunks.push(payload);
        }
      }
      offset += 8 + payloadLength;
    }

    if (offset > 0) {
      pending = offset === pending.length ? Buffer.alloc(0) : Buffer.from(pending.subarray(offset));
    }
  };

  const finish = (): DemuxedStreams => ({
    stdout: Buffer.concat(stdoutChunks),
    stderr: Buffer.concat(stderrChunks),
    combined: Buffer.concat(combinedChunks),
  });

  return { push, finish };
};

const looksLikeMultiplexedStream = (buf: Buffer): boolean => {
  if (buf.length < 8) return false;
  let offset = 0;
  while (offset < buf.length) {
    if (buf.length - offset < 8) return false;
    const streamType = buf[offset]!;
    if (
      (streamType !== 0 && streamType !== 1 && streamType !== 2) ||
      buf[offset + 1] !== 0 ||
      buf[offset + 2] !== 0 ||
      buf[offset + 3] !== 0
    ) {
      return false;
    }
    const payloadLength = buf.readUInt32BE(offset + 4);
    offset += 8 + payloadLength;
    if (offset > buf.length) return false;
  }
  return offset === buf.length;
};

export const decodeDockerLogs = (body: Buffer, contentType: string | undefined, isTty?: boolean): string => {
  if (body.length === 0) return "";
  const normalizedType = (contentType ?? "").toLowerCase();
  if (normalizedType.includes("application/vnd.docker.raw-stream") || isTty === true) {
    return body.toString("utf8");
  }
  if (
    normalizedType.includes("application/vnd.docker.multiplexed-stream") ||
    isTty === false ||
    looksLikeMultiplexedStream(body)
  ) {
    const demuxer = createDockerStreamDemuxer();
    demuxer.push(body);
    return demuxer.finish().combined.toString("utf8");
  }
  return body.toString("utf8");
};

const RFC3339_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Converts a `since` option value into the numeric `seconds[.nanoseconds]` format accepted by the
 * Docker Engine `/containers/<id>/logs` API. Returns `null` for relative Go durations (e.g. `5m`,
 * `10s`) or unrecognized formats so callers fall back to `docker compose logs --since`.
 */
export const toEngineSinceParam = (since: string): string | null => {
  const trimmed = since.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return trimmed;
  }
  const match = RFC3339_TIMESTAMP.exec(trimmed);
  if (!match) {
    return null;
  }
  const [, datePart, timePart, rawFraction, rawTz] = match;
  const tzPart = rawTz ? rawTz.replace(/^([+-]\d{2})(\d{2})$/, "$1:$2") : "";
  // Normalize space separator to `T` and strip subseconds before Date.parse so nanosecond precision is preserved.
  const baseIso = timePart ? `${datePart}T${timePart}${tzPart}` : `${datePart}T00:00:00Z`;
  const baseMs = Date.parse(baseIso);
  if (!Number.isFinite(baseMs) || baseMs < 0) {
    return null;
  }
  const wholeSeconds = Math.floor(baseMs / 1000);
  if (rawFraction) {
    return `${wholeSeconds}.${rawFraction.slice(0, 9)}`;
  }
  return String(wholeSeconds);
};

// Per-stack container ID cache keyed by `${socketPath}\0${projectName}` -> Map<service, CachedContainerEntry>.
// Shared across ComposeClient instances in the same process so per-test clients reuse resolved IDs and
// lifecycle invalidations (e.g. from `fileCompose.up`) take effect for every client targeting that stack.
const stackContainerCaches = new Map<string, Map<string, CachedContainerEntry>>();

const stackCacheKey = (socketPath: string, projectName: string): string => `${socketPath}\0${projectName}`;

const getStackCache = (socketPath: string, projectName: string): Map<string, CachedContainerEntry> => {
  const key = stackCacheKey(socketPath, projectName);
  let cache = stackContainerCaches.get(key);
  if (!cache) {
    cache = new Map();
    stackContainerCaches.set(key, cache);
  }
  return cache;
};

/**
 * Invalidates cached `service -> containerId` entries for `projectName`.
 * When `services` is omitted or empty, clears every service cached for that project.
 */
export const invalidateStackContainerCache = (projectName: string, services?: readonly string[]): void => {
  const suffix = `\0${projectName}`;
  for (const [key, cache] of stackContainerCaches) {
    if (!key.endsWith(suffix)) continue;
    if (!services || services.length === 0) {
      cache.clear();
    } else {
      for (const service of services) {
        cache.delete(service);
      }
    }
  }
};

/** Clears all cached container IDs across all stacks. Intended for test isolation. */
export const clearAllStackContainerCaches = (): void => {
  stackContainerCaches.clear();
};

export const getCachedContainerId = (socketPath: string, projectName: string, service: string): string | undefined =>
  stackContainerCaches.get(stackCacheKey(socketPath, projectName))?.get(service)?.id;

const setCachedContainerEntry = (
  socketPath: string,
  projectName: string,
  service: string,
  entry: CachedContainerEntry
): void => {
  const cache = getStackCache(socketPath, projectName);
  const existing = cache.get(service);
  const sameContainer = existing?.id === entry.id;
  cache.set(service, {
    id: entry.id,
    tty: entry.tty ?? (sameContainer ? existing?.tty : undefined),
    multipleReplicas: entry.multipleReplicas ?? (sameContainer ? existing?.multipleReplicas : undefined),
  });
};

const evictCachedContainer = (socketPath: string, projectName: string, service: string): void => {
  stackContainerCaches.get(stackCacheKey(socketPath, projectName))?.delete(service);
};

const containerReplicaNumber = (labels: Record<string, string> | undefined): number => {
  const raw = labels?.["com.docker.compose.container-number"];
  if (!raw) return Number.MAX_SAFE_INTEGER;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
};

const containerCleanName = (names: readonly string[] | undefined): string => (names?.[0] ?? "").replace(/^\//, "");

/** Sorts Compose containers deterministically so replica #1 is always picked first for a service. */
const sortProjectContainers = (containers: readonly DockerContainerSummaryRecord[]): DockerContainerSummaryRecord[] =>
  [...containers].sort((a, b) => {
    const numDiff = containerReplicaNumber(a.Labels) - containerReplicaNumber(b.Labels);
    if (numDiff !== 0) return numDiff;
    return containerCleanName(a.Names).localeCompare(containerCleanName(b.Names));
  });

type RawHttpResponse = {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
};

const makeCanceledError = (opts: DockerRequestOptions): CommandCanceledError =>
  new CommandCanceledError("docker", [opts.commandDescription], opts.private);

const makeTimeoutError = (opts: DockerRequestOptions): CommandTimeoutError =>
  new CommandTimeoutError("docker", [opts.commandDescription], opts.reportTimeoutMs ?? opts.timeoutMs, opts.private);

const dockerHttpRequest = (
  socketPath: string,
  method: string,
  path: string,
  options: DockerRequestOptions & { body?: unknown }
): Promise<RawHttpResponse> => {
  const { promise, resolve, reject } = Promise.withResolvers<RawHttpResponse>();

  if (options.signal?.aborted) {
    reject(makeCanceledError(options));
    return promise;
  }

  const payload = options.body !== undefined ? Buffer.from(JSON.stringify(options.body), "utf8") : undefined;
  const headers: http.OutgoingHttpHeaders = payload
    ? { "Content-Type": "application/json", "Content-Length": String(payload.length) }
    : {};

  let settled = false;
  let ending: "timeout" | "canceled" | undefined;

  const req = http.request({
    socketPath,
    agent: false,
    method,
    path,
    headers,
  });

  const finish = (): void => {
    clearTimeout(timeoutTimer);
    options.signal?.removeEventListener("abort", onAbort);
  };

  const settleResolve = (value: RawHttpResponse): void => {
    if (settled) return;
    settled = true;
    finish();
    resolve(value);
  };

  const settleReject = (error: unknown): void => {
    if (settled) return;
    settled = true;
    finish();
    reject(error);
  };

  const abortRequest = (reason: "timeout" | "canceled"): void => {
    ending ??= reason;
    req.destroy();
    settleReject(reason === "timeout" ? makeTimeoutError(options) : makeCanceledError(options));
  };

  const timeoutTimer = setTimeout(() => abortRequest("timeout"), Math.max(1, options.timeoutMs));
  const onAbort = (): void => abortRequest("canceled");
  options.signal?.addEventListener("abort", onAbort, { once: true });

  req.on("response", (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("end", () => {
      if (ending === "timeout") {
        settleReject(makeTimeoutError(options));
        return;
      }
      if (ending === "canceled") {
        settleReject(makeCanceledError(options));
        return;
      }
      settleResolve({
        statusCode: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
      });
    });
    res.on("error", (error) => {
      if (ending === "timeout") {
        settleReject(makeTimeoutError(options));
      } else if (ending === "canceled") {
        settleReject(makeCanceledError(options));
      } else {
        settleReject(error);
      }
    });
  });

  req.on("error", (error) => {
    if (ending === "timeout") {
      settleReject(makeTimeoutError(options));
      return;
    }
    if (ending === "canceled") {
      settleReject(makeCanceledError(options));
      return;
    }
    if (isSocketUnavailableError(error)) {
      settleReject(new DockerSocketUnavailableError(socketPath, error));
      return;
    }
    settleReject(error);
  });

  if (payload) {
    req.write(payload);
  }
  req.end();

  return promise;
};

const dockerJsonRequest = async <T>(
  socketPath: string,
  method: string,
  path: string,
  options: DockerRequestOptions & { body?: unknown }
): Promise<T> => {
  const response = await dockerHttpRequest(socketPath, method, path, options);
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new DockerHttpError(method, path, response.statusCode, response.body.toString("utf8"));
  }
  const text = response.body.toString("utf8").trim();
  return (text ? JSON.parse(text) : undefined) as T;
};

const startAndHijackExec = (
  socketPath: string,
  execId: string,
  options: DockerExecOptions
): Promise<DemuxedStreams> => {
  const { promise, resolve, reject } = Promise.withResolvers<DemuxedStreams>();

  if (options.signal?.aborted) {
    reject(makeCanceledError(options));
    return promise;
  }

  const startPayload = Buffer.from(JSON.stringify({ Detach: false, Tty: false }), "utf8");
  const path = `/exec/${encodeURIComponent(execId)}/start`;
  let settled = false;
  let ending: "timeout" | "canceled" | undefined;
  let activeSocket: Socket | undefined;

  const req = http.request({
    socketPath,
    agent: false,
    method: "POST",
    path,
    headers: {
      "Content-Type": "application/json",
      "Content-Length": String(startPayload.length),
      "Connection": "Upgrade",
      "Upgrade": "tcp",
    },
  });

  const finish = (): void => {
    clearTimeout(timeoutTimer);
    options.signal?.removeEventListener("abort", onAbort);
  };

  const settleResolve = (streams: DemuxedStreams): void => {
    if (settled) return;
    settled = true;
    finish();
    resolve(streams);
  };

  const settleReject = (error: unknown): void => {
    if (settled) return;
    settled = true;
    finish();
    reject(error);
  };

  const abortExec = (reason: "timeout" | "canceled"): void => {
    ending ??= reason;
    activeSocket?.destroy();
    req.destroy();
    settleReject(reason === "timeout" ? makeTimeoutError(options) : makeCanceledError(options));
  };

  const timeoutTimer = setTimeout(() => abortExec("timeout"), Math.max(1, options.timeoutMs));
  const onAbort = (): void => abortExec("canceled");
  options.signal?.addEventListener("abort", onAbort, { once: true });

  req.on("upgrade", (_res, socket, head) => {
    activeSocket = socket;
    const demuxer = createDockerStreamDemuxer();
    if (head.length > 0) {
      demuxer.push(head);
    }

    let readEnded = false;
    socket.on("data", (chunk: Buffer) => demuxer.push(chunk));
    socket.on("end", () => {
      readEnded = true;
      if (ending === "timeout") {
        settleReject(makeTimeoutError(options));
        return;
      }
      if (ending === "canceled") {
        settleReject(makeCanceledError(options));
        return;
      }
      settleResolve(demuxer.finish());
    });
    socket.on("close", () => {
      if (ending === "timeout") {
        settleReject(makeTimeoutError(options));
        return;
      }
      if (ending === "canceled") {
        settleReject(makeCanceledError(options));
        return;
      }
      settleResolve(demuxer.finish());
    });
    socket.on("error", (error) => {
      if (ending === "timeout") {
        settleReject(makeTimeoutError(options));
        return;
      }
      if (ending === "canceled") {
        settleReject(makeCanceledError(options));
        return;
      }
      // If the in-container process exited before reading all of stdin, writing to the upgraded
      // socket can raise EPIPE/ECONNRESET; let close/inspect report the real exit code instead.
      const code = isErrnoError(error) ? error.code : undefined;
      if (readEnded || (options.input !== undefined && (code === "EPIPE" || code === "ECONNRESET"))) {
        return;
      }
      settleReject(error);
    });

    if (options.input !== undefined && !socket.destroyed && !socket.writableEnded) {
      socket.end(options.input);
    }
  });

  // Fallback if the daemon responds with a normal HTTP response instead of 101 Switching Protocols
  // (for example HTTP 404/409/500 errors, or an HTTP 200 stream when AttachStdin is false).
  req.on("response", (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("end", () => {
      if (ending === "timeout") {
        settleReject(makeTimeoutError(options));
        return;
      }
      if (ending === "canceled") {
        settleReject(makeCanceledError(options));
        return;
      }
      const body = Buffer.concat(chunks);
      const statusCode = res.statusCode ?? 0;
      if (statusCode < 200 || statusCode >= 300) {
        settleReject(new DockerHttpError("POST", path, statusCode, body.toString("utf8")));
        return;
      }
      const demuxer = createDockerStreamDemuxer();
      demuxer.push(body);
      settleResolve(demuxer.finish());
    });
    res.on("error", (error) => {
      if (ending === "timeout") {
        settleReject(makeTimeoutError(options));
      } else if (ending === "canceled") {
        settleReject(makeCanceledError(options));
      } else {
        settleReject(error);
      }
    });
  });

  req.on("error", (error) => {
    if (ending === "timeout") {
      settleReject(makeTimeoutError(options));
      return;
    }
    if (ending === "canceled") {
      settleReject(makeCanceledError(options));
      return;
    }
    if (isSocketUnavailableError(error)) {
      settleReject(new DockerSocketUnavailableError(socketPath, error));
      return;
    }
    settleReject(error);
  });

  req.write(startPayload);
  req.end();

  return promise;
};

export type DockerEngineClient = {
  readonly socketPath: string;
  listProjectContainers: (
    projectName: string,
    options: DockerRequestOptions & { all?: boolean; services?: readonly string[] }
  ) => Promise<DockerContainerSummaryRecord[]>;
  inspectServiceContainer: (
    projectName: string,
    service: string,
    options: DockerRequestOptions
  ) => Promise<DockerContainerInspectRecord | null>;
  getServiceLogs: (projectName: string, service: string, options: DockerLogsOptions) => Promise<string | null>;
  execInService: (
    projectName: string,
    service: string,
    command: readonly string[],
    options: DockerExecOptions
  ) => Promise<RunResult | null>;
};

export const createDockerEngineClient = (socketPath: string): DockerEngineClient => {
  const fetchProjectContainers = async (
    projectName: string,
    options: DockerRequestOptions & { all: boolean }
  ): Promise<DockerContainerSummaryRecord[]> => {
    const filters = JSON.stringify({
      label: [`com.docker.compose.project=${projectName}`],
    });
    const path = `/containers/json?all=${options.all ? "true" : "false"}&filters=${encodeURIComponent(filters)}`;
    const raw = await dockerJsonRequest<DockerContainerSummaryRecord[]>(socketPath, "GET", path, options);
    const nonOneOff = (Array.isArray(raw) ? raw : []).filter(
      (container) => container.Labels?.["com.docker.compose.oneoff"] !== "True"
    );
    const sorted = sortProjectContainers(nonOneOff);

    // Populate the per-stack service -> containerId cache (keeping the primary replica per service).
    const serviceCounts = new Map<string, number>();
    for (const container of sorted) {
      const service = container.Labels?.["com.docker.compose.service"];
      if (service) {
        serviceCounts.set(service, (serviceCounts.get(service) ?? 0) + 1);
      }
    }
    const seenServices = new Set<string>();
    for (const container of sorted) {
      const service = container.Labels?.["com.docker.compose.service"];
      if (service && !seenServices.has(service)) {
        seenServices.add(service);
        setCachedContainerEntry(socketPath, projectName, service, {
          id: container.Id,
          multipleReplicas: (serviceCounts.get(service) ?? 0) > 1,
        });
      }
    }

    return sorted;
  };

  const resolveServiceContainerId = async (
    projectName: string,
    service: string,
    options: DockerRequestOptions
  ): Promise<{ id: string; fromCache: boolean } | null> => {
    const cached = getCachedContainerId(socketPath, projectName, service);
    if (cached) {
      return { id: cached, fromCache: true };
    }
    const containers = await fetchProjectContainers(projectName, { ...options, all: true });
    const match = containers.find((container) => container.Labels?.["com.docker.compose.service"] === service);
    if (!match) {
      return null;
    }
    return { id: match.Id, fromCache: false };
  };

  const inspectContainerById = async (
    containerId: string,
    options: DockerRequestOptions
  ): Promise<DockerContainerInspectRecord> =>
    dockerJsonRequest<DockerContainerInspectRecord>(
      socketPath,
      "GET",
      `/containers/${encodeURIComponent(containerId)}/json`,
      options
    );

  const listProjectContainers: DockerEngineClient["listProjectContainers"] = async (projectName, options) => {
    const containers = await fetchProjectContainers(projectName, {
      ...options,
      all: options.all !== false,
    });
    if (!options.services || options.services.length === 0) {
      return containers;
    }
    const allowed = new Set(options.services);
    return containers.filter((container) => {
      const service = container.Labels?.["com.docker.compose.service"] ?? "";
      return allowed.has(service);
    });
  };

  const inspectServiceContainer: DockerEngineClient["inspectServiceContainer"] = async (
    projectName,
    service,
    options
  ) => {
    const resolved = await resolveServiceContainerId(projectName, service, options);
    if (!resolved) {
      return null;
    }

    try {
      const inspected = await inspectContainerById(resolved.id, options);
      setCachedContainerEntry(socketPath, projectName, service, {
        id: inspected.Id,
        tty: inspected.Config?.Tty,
      });
      return inspected;
    } catch (error) {
      if (error instanceof DockerHttpError && error.statusCode === 404) {
        evictCachedContainer(socketPath, projectName, service);
        if (!resolved.fromCache) {
          return null;
        }
        // Container may have been recreated externally; refresh once.
        const refreshed = await resolveServiceContainerId(projectName, service, options);
        if (!refreshed) {
          return null;
        }
        try {
          const inspected = await inspectContainerById(refreshed.id, options);
          setCachedContainerEntry(socketPath, projectName, service, {
            id: inspected.Id,
            tty: inspected.Config?.Tty,
          });
          return inspected;
        } catch (retryError) {
          if (retryError instanceof DockerHttpError && retryError.statusCode === 404) {
            evictCachedContainer(socketPath, projectName, service);
            return null;
          }
          throw retryError;
        }
      }
      throw error;
    }
  };

  const fetchLogsById = async (
    projectName: string,
    service: string,
    containerId: string,
    options: DockerLogsOptions,
    engineSince: string | undefined
  ): Promise<string> => {
    const params = new URLSearchParams({
      stdout: "1",
      stderr: "1",
      tail: options.tailLines !== undefined ? String(options.tailLines) : "all",
      timestamps: options.timestamps ? "1" : "0",
    });
    if (engineSince) {
      params.set("since", engineSince);
    }
    const path = `/containers/${encodeURIComponent(containerId)}/logs?${params.toString()}`;
    const response = await dockerHttpRequest(socketPath, "GET", path, options);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new DockerHttpError("GET", path, response.statusCode, response.body.toString("utf8"));
    }
    const cachedTty = stackContainerCaches.get(stackCacheKey(socketPath, projectName))?.get(service)?.tty;
    return decodeDockerLogs(response.body, response.headers["content-type"], cachedTty);
  };

  const getServiceLogs: DockerEngineClient["getServiceLogs"] = async (projectName, service, options) => {
    let engineSince: string | undefined;
    if (options.since !== undefined) {
      const converted = toEngineSinceParam(options.since);
      if (converted === null) {
        return null;
      }
      engineSince = converted;
    }

    const resolved = await resolveServiceContainerId(projectName, service, options);
    if (!resolved) {
      return null;
    }

    // Scaled services have multiple containers; fall back to `docker compose logs` to merge all replicas.
    if (stackContainerCaches.get(stackCacheKey(socketPath, projectName))?.get(service)?.multipleReplicas) {
      return null;
    }

    try {
      return await fetchLogsById(projectName, service, resolved.id, options, engineSince);
    } catch (error) {
      if (error instanceof DockerHttpError && error.statusCode === 404) {
        evictCachedContainer(socketPath, projectName, service);
        if (!resolved.fromCache) {
          return null;
        }
        const refreshed = await resolveServiceContainerId(projectName, service, options);
        if (!refreshed) {
          return null;
        }
        if (stackContainerCaches.get(stackCacheKey(socketPath, projectName))?.get(service)?.multipleReplicas) {
          return null;
        }
        try {
          return await fetchLogsById(projectName, service, refreshed.id, options, engineSince);
        } catch (retryError) {
          if (retryError instanceof DockerHttpError && retryError.statusCode === 404) {
            evictCachedContainer(socketPath, projectName, service);
            return null;
          }
          throw retryError;
        }
      }
      throw error;
    }
  };

  const execInService: DockerEngineClient["execInService"] = async (projectName, service, command, options) => {
    if (command.length === 0) {
      return null;
    }
    const deadline = Date.now() + options.timeoutMs;
    const remainingMs = (): number => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw makeTimeoutError(options);
      }
      return remaining;
    };

    const execStepOptions = (stepTimeoutMs: number): DockerExecOptions => ({
      ...options,
      timeoutMs: stepTimeoutMs,
      reportTimeoutMs: options.reportTimeoutMs ?? options.timeoutMs,
    });

    const resolved = await resolveServiceContainerId(projectName, service, execStepOptions(remainingMs()));
    if (!resolved) {
      return null;
    }

    const envEntries = Object.entries(options.env ?? {}).map(([key, value]) => `${key}=${value}`);
    const createBody = {
      AttachStdin: options.input !== undefined,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Cmd: [...command],
      ...(envEntries.length > 0 ? { Env: envEntries } : {}),
      ...(options.workdir ? { WorkingDir: options.workdir } : {}),
      ...(options.user ? { User: options.user } : {}),
    };

    const createExec = (containerId: string) =>
      dockerJsonRequest<{ Id: string }>(socketPath, "POST", `/containers/${encodeURIComponent(containerId)}/exec`, {
        ...execStepOptions(remainingMs()),
        body: createBody,
      });

    let execId: string;
    try {
      const created = await createExec(resolved.id);
      execId = created.Id;
    } catch (error) {
      if (error instanceof DockerHttpError && error.statusCode === 400) {
        return null;
      }
      if (error instanceof DockerHttpError && (error.statusCode === 404 || error.statusCode === 409)) {
        evictCachedContainer(socketPath, projectName, service);
        if (!resolved.fromCache) {
          return null;
        }
        const refreshed = await resolveServiceContainerId(projectName, service, execStepOptions(remainingMs()));
        if (!refreshed || refreshed.id === resolved.id) {
          return null;
        }
        try {
          const created = await createExec(refreshed.id);
          execId = created.Id;
        } catch (retryError) {
          if (
            retryError instanceof DockerHttpError &&
            (retryError.statusCode === 400 || retryError.statusCode === 404 || retryError.statusCode === 409)
          ) {
            if (retryError.statusCode !== 400) {
              evictCachedContainer(socketPath, projectName, service);
            }
            return null;
          }
          throw retryError;
        }
      } else {
        throw error;
      }
    }

    let streams: DemuxedStreams;
    try {
      streams = await startAndHijackExec(socketPath, execId, execStepOptions(remainingMs()));
    } catch (error) {
      if (error instanceof DockerHttpError && (error.statusCode === 404 || error.statusCode === 409)) {
        evictCachedContainer(socketPath, projectName, service);
        return null;
      }
      throw error;
    }

    type ExecInspectResponse = { Running?: boolean; ExitCode?: number | null };
    let inspected: ExecInspectResponse;
    while (true) {
      inspected = await dockerJsonRequest<ExecInspectResponse>(
        socketPath,
        "GET",
        `/exec/${encodeURIComponent(execId)}/json`,
        execStepOptions(remainingMs())
      );
      if (!inspected.Running) {
        break;
      }
      const sleepMs = Math.min(EXEC_INSPECT_POLL_MS, remainingMs());
      await delay(sleepMs, undefined, { signal: options.signal }).catch(() => {
        throw makeCanceledError(options);
      });
    }

    const status = typeof inspected.ExitCode === "number" ? inspected.ExitCode : null;
    return {
      status,
      signal: null,
      stdout: streams.stdout.toString("utf8"),
      stderr: streams.stderr.toString("utf8"),
      stdoutBytes: streams.stdout,
      stderrBytes: streams.stderr,
    };
  };

  return {
    socketPath,
    listProjectContainers,
    inspectServiceContainer,
    getServiceLogs,
    execInService,
  };
};
