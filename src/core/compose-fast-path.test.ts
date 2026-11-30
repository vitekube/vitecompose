import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearAllStackContainerCaches, DockerHttpError } from "./docker-engine.ts";
import type { RunResult } from "./process.ts";
import { createTestProfiler } from "./profile.ts";
import { WaitTimeoutError } from "./wait.ts";

const runMock = vi.fn<(...args: unknown[]) => Promise<RunResult>>();
const runCheckedMock = vi.fn<(...args: unknown[]) => Promise<RunResult>>();

vi.mock("./process.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./process.ts")>();
  return {
    ...actual,
    run: (...args: unknown[]) => runMock(...args),
    runChecked: (...args: unknown[]) => runCheckedMock(...args),
  };
});

const { createComposeClient } = await import("./compose.ts");

const okResult = (stdout = "", stderr = ""): RunResult => ({
  status: 0,
  signal: null,
  stdout,
  stderr,
  stdoutBytes: Buffer.from(stdout, "utf8"),
  stderrBytes: Buffer.from(stderr, "utf8"),
});

const encodeFrame = (streamType: 1 | 2, text: string): Buffer => {
  const payload = Buffer.from(text, "utf8");
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
};

const savedDockerHost = process.env.DOCKER_HOST;
const savedDockerContext = process.env.DOCKER_CONTEXT;
const cleanupDirs: string[] = [];
const activeServers: http.Server[] = [];

const startMockEngine = async (options: {
  getContainers: () => Array<{
    id: string;
    service: string;
    state: string;
    health?: string;
    exitCode?: number;
    hostPort?: number;
    logs?: string;
    failExecInspectStatus?: number;
  }>;
  onLogsQuery?: (params: URLSearchParams) => void;
}) => {
  const dir = await mkdtemp(join(tmpdir(), "vc-fast-"));
  cleanupDirs.push(dir);
  const socketPath = join(dir, "docker.sock");
  const requests: string[] = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push(`${req.method} ${url.pathname}`);
    const list = options.getContainers();

    if (url.pathname === "/containers/json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          list.map((c) => ({
            Id: c.id,
            Names: [`/demo-${c.service}-1`],
            Labels: {
              "com.docker.compose.project": "demo",
              "com.docker.compose.service": c.service,
              "com.docker.compose.oneoff": "False",
            },
            State: c.state,
            Status:
              c.state === "exited"
                ? `Exited (${c.exitCode ?? 0}) 1s ago`
                : c.health
                  ? `Up 5s (${c.health === "starting" ? "health: starting" : c.health})`
                  : "Up 5s",
            Ports: c.hostPort ? [{ IP: "0.0.0.0", PrivatePort: 80, PublicPort: c.hostPort, Type: "tcp" }] : [],
          }))
        )
      );
      return;
    }

    for (const c of list) {
      if (url.pathname === `/containers/${c.id}/json`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            Id: c.id,
            Name: `/demo-${c.service}-1`,
            State: {
              Status: c.state,
              ExitCode: c.exitCode ?? 0,
              ...(c.health ? { Health: { Status: c.health } } : {}),
            },
            Config: { Tty: false, Labels: { "com.docker.compose.service": c.service } },
            NetworkSettings: {
              Ports: c.hostPort ? { "80/tcp": [{ HostIp: "0.0.0.0", HostPort: String(c.hostPort) }] } : {},
            },
          })
        );
        return;
      }
      if (url.pathname === `/containers/${c.id}/logs`) {
        options.onLogsQuery?.(url.searchParams);
        res.writeHead(200, { "Content-Type": "application/vnd.docker.multiplexed-stream" });
        res.end(encodeFrame(1, c.logs ?? ""));
        return;
      }
      if (req.method === "POST" && url.pathname === `/containers/${c.id}/exec`) {
        if (c.state !== "running") {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: `Container ${c.id} is not running` }));
          return;
        }
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ Id: `exec-${c.id}` }));
        return;
      }
      if (req.method === "GET" && url.pathname === `/exec/exec-${c.id}/json`) {
        if (c.failExecInspectStatus) {
          res.writeHead(c.failExecInspectStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "daemon error after exec started" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ Running: false, ExitCode: 0 }));
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  });

  server.on("upgrade", (req: http.IncomingMessage, socket: Socket) => {
    const id = req.url?.replace("/exec/exec-", "").replace("/start", "") ?? "unknown";
    socket.write(
      "HTTP/1.1 101 UPGRADED\r\n" +
        "Content-Type: application/vnd.docker.multiplexed-stream\r\n" +
        "Connection: Upgrade\r\n" +
        "Upgrade: tcp\r\n\r\n"
    );
    socket.write(encodeFrame(1, `from:${id}\n`));
    socket.end();
  });

  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return { socketPath, requests };
};

const target = {
  projectName: "demo",
  composeFiles: ["/app/docker-compose.yaml"],
  cwd: "/app",
};

beforeEach(() => {
  clearAllStackContainerCaches();
  runMock.mockReset();
  runCheckedMock.mockReset();
  runCheckedMock.mockResolvedValue(okResult());
  runMock.mockResolvedValue(okResult());
});

afterEach(async () => {
  clearAllStackContainerCaches();
  if (savedDockerHost === undefined) delete process.env.DOCKER_HOST;
  else process.env.DOCKER_HOST = savedDockerHost;
  if (savedDockerContext === undefined) delete process.env.DOCKER_CONTEXT;
  else process.env.DOCKER_CONTEXT = savedDockerContext;

  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ComposeClient fast Docker Engine path", () => {
  it("routes ps, inspect, logs, exec, port, waitForHealthy, and waitForLogs without spawning docker compose", async () => {
    let pollCount = 0;
    const { socketPath, requests } = await startMockEngine({
      getContainers: () => {
        pollCount++;
        return [
          {
            id: "cid-web",
            service: "web",
            state: "running",
            health: pollCount >= 4 ? "healthy" : "starting",
            hostPort: 54321,
            logs: pollCount >= 6 ? "booted\nserver-ready\n" : "booted\n",
          },
        ];
      },
    });

    process.env.DOCKER_HOST = `unix://${socketPath}`;
    const compose = createComposeClient(target);

    const listed = await compose.ps();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: "cid-web", service: "web", state: "running", health: "starting" });

    const healthy = await compose.waitForHealthy("web", { intervalMs: 5, timeoutMs: 2_000 });
    expect(healthy).toMatchObject({ id: "cid-web", health: "healthy" });

    const logText = await compose.waitForLogs("web", "server-ready", { intervalMs: 5, timeoutMs: 2_000 });
    expect(logText).toContain("server-ready");

    const execResult = await compose.exec("web", ["echo", "hi"]);
    expect(execResult.status).toBe(0);
    expect(execResult.stdout).toBe("from:cid-web\n");

    const binding = await compose.port("web", 80);
    expect(binding).toEqual({ host: "127.0.0.1", port: 54321 });

    // Zero CLI spawns occurred on any hot path or wait poll tick.
    expect(runCheckedMock).not.toHaveBeenCalled();
    expect(runMock).not.toHaveBeenCalled();

    // Only the initial ps() listed /containers/json; every subsequent inspect/wait/logs/exec/port used the cached ID.
    expect(requests.filter((entry) => entry === "GET /containers/json")).toHaveLength(1);
  });

  it("invalidates cached container IDs after up, down, restart, stop, kill, and start (including across clients)", async () => {
    let webId = "cid-web-v1";
    const { socketPath, requests } = await startMockEngine({
      getContainers: () => [{ id: webId, service: "web", state: "running", health: "healthy" }],
    });

    process.env.DOCKER_HOST = `unix://${socketPath}`;
    const fileCompose = createComposeClient(target);
    const testCompose = createComposeClient(target);

    // Warm cache through testCompose.
    expect((await testCompose.exec("web", ["id"])).stdout).toBe("from:cid-web-v1\n");
    const listCount = () => requests.filter((r) => r === "GET /containers/json").length;
    expect(listCount()).toBe(1);

    // Warm hit through fileCompose shares the same per-stack cache.
    expect((await fileCompose.inspect("web"))?.id).toBe("cid-web-v1");
    expect(listCount()).toBe(1);

    const lifecycleOps: Array<[string, () => Promise<void>]> = [
      ["up", () => fileCompose.up({ forceRecreate: true })],
      ["down", () => fileCompose.down()],
      ["restart", () => fileCompose.restart("web")],
      ["stop", () => fileCompose.stop("web")],
      ["kill", () => fileCompose.kill("web")],
      ["start", () => fileCompose.start("web")],
    ];

    let version = 1;
    let expectedLists = 1;
    for (const [_name, runOp] of lifecycleOps) {
      version++;
      webId = `cid-web-v${version}`;
      await runOp();
      expectedLists++;
      const execRes = await testCompose.exec("web", ["id"]);
      expect(execRes.stdout).toBe(`from:cid-web-v${version}\n`);
      expect(listCount()).toBe(expectedLists);
    }
  });
});

describe("ComposeClient CLI fallback", () => {
  it("falls back transparently to docker compose CLI when DOCKER_HOST is remote (tcp/ssh)", async () => {
    for (const remoteHost of ["tcp://127.0.0.1:2375", "ssh://user@remote-host"]) {
      runCheckedMock.mockReset();
      runMock.mockReset();
      runCheckedMock
        .mockResolvedValueOnce(
          okResult(JSON.stringify({ ID: "cli-1", Name: "demo-web-1", Service: "web", State: "running", Status: "Up" }))
        )
        .mockResolvedValueOnce(okResult("log-from-cli\n"))
        .mockResolvedValueOnce(okResult("0.0.0.0:44444\n"));
      runMock.mockResolvedValueOnce(okResult("exec-from-cli\n"));

      process.env.DOCKER_HOST = remoteHost;
      const compose = createComposeClient(target);

      expect(await compose.inspect("web")).toMatchObject({ id: "cli-1", service: "web" });
      expect(await compose.logs("web")).toBe("log-from-cli\n");
      expect(await compose.port("web", 80)).toEqual({ host: "127.0.0.1", port: 44444 });
      expect((await compose.exec("web", ["echo", "hi"])).stdout).toBe("exec-from-cli\n");

      expect(runCheckedMock).toHaveBeenCalledTimes(3);
      expect(runMock).toHaveBeenCalledTimes(1);
    }
  });

  it("falls back transparently when the local Unix socket is unavailable (ENOENT)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vc-missing-"));
    cleanupDirs.push(dir);
    process.env.DOCKER_HOST = `unix://${join(dir, "nonexistent.sock")}`;

    runCheckedMock
      .mockResolvedValueOnce(
        okResult(JSON.stringify({ ID: "cli-2", Name: "demo-web-1", Service: "web", State: "running", Status: "Up" }))
      )
      .mockResolvedValueOnce(okResult("cli-logs\n"));
    runMock.mockResolvedValueOnce(okResult("cli-exec\n"));

    const compose = createComposeClient(target);
    expect(await compose.inspect("web")).toMatchObject({ id: "cli-2" });
    expect(await compose.logs("web")).toBe("cli-logs\n");
    expect((await compose.exec("web", ["true"])).stdout).toBe("cli-exec\n");

    expect(runCheckedMock).toHaveBeenCalledTimes(2);
    expect(runMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to CLI for Compose-specific options (ps profiles, relative logs since, port index > 1, stopped exec)", async () => {
    const { socketPath } = await startMockEngine({
      getContainers: () => [{ id: "cid-stopped", service: "worker", state: "exited", exitCode: 0 }],
    });
    process.env.DOCKER_HOST = `unix://${socketPath}`;

    runCheckedMock
      .mockResolvedValueOnce(okResult("[]"))
      .mockResolvedValueOnce(okResult("relative-since-logs\n"))
      .mockResolvedValueOnce(okResult("127.0.0.1:50002\n"));
    runMock.mockResolvedValueOnce({
      status: 1,
      signal: null,
      stdout: "",
      stderr: "service worker is not running",
      stdoutBytes: Buffer.alloc(0),
      stderrBytes: Buffer.from("service worker is not running"),
    });

    const compose = createComposeClient(target);

    expect(await compose.ps({ profiles: ["jobs"] })).toEqual([]);
    expect(await compose.logs("worker", { since: "5m" })).toBe("relative-since-logs\n");
    expect(await compose.port("worker", 80, { index: 2 })).toEqual({ host: "127.0.0.1", port: 50002 });

    const stoppedExec = await compose.exec("worker", ["true"]);
    expect(stoppedExec.status).toBe(1);
    expect(stoppedExec.stderr).toContain("not running");

    expect(runCheckedMock).toHaveBeenCalledTimes(3);
    expect(runMock).toHaveBeenCalledTimes(1);
  });

  it("converts RFC3339 logs since to numeric unix seconds on the fast path and falls back to CLI for scaled services", async () => {
    let capturedSince: string | null = null;
    const { socketPath } = await startMockEngine({
      getContainers: () => [
        { id: "cid-web", service: "web", state: "running", logs: "web-log\n" },
        { id: "cid-worker-1", service: "worker", state: "running", logs: "w1\n" },
        { id: "cid-worker-2", service: "worker", state: "running", logs: "w2\n" },
      ],
      onLogsQuery: (params) => {
        capturedSince = params.get("since");
      },
    });
    process.env.DOCKER_HOST = `unix://${socketPath}`;
    runCheckedMock.mockResolvedValueOnce(okResult("w1\nw2\n"));

    const compose = createComposeClient(target);

    // Single-replica RFC3339 since stays on fast path and sends numeric seconds to Engine API.
    expect(await compose.logs("web", { since: "2020-01-01T00:00:00Z" })).toBe("web-log\n");
    expect(capturedSince).toBe("1577836800");
    expect(runCheckedMock).not.toHaveBeenCalled();

    // Scaled service falls back to docker compose logs so all replicas are merged.
    expect(await compose.logs("worker")).toBe("w1\nw2\n");
    expect(runCheckedMock).toHaveBeenCalledTimes(1);
  });

  it("does not re-run exec via CLI when an HTTP error happens after the command already started", async () => {
    const { socketPath } = await startMockEngine({
      getContainers: () => [{ id: "cid-web", service: "web", state: "running", failExecInspectStatus: 500 }],
    });
    process.env.DOCKER_HOST = `unix://${socketPath}`;

    const compose = createComposeClient(target);
    await expect(compose.exec("web", ["non-idempotent-cmd"])).rejects.toBeInstanceOf(DockerHttpError);
    expect(runMock).not.toHaveBeenCalled();
  });

  it("profiles compose operations across both Engine socket and CLI fallback without double-counting waits", async () => {
    const { socketPath } = await startMockEngine({
      getContainers: () => [
        { id: "cid-web", service: "web", state: "running", health: "healthy", hostPort: 54321, logs: "ready-line\n" },
      ],
    });
    process.env.DOCKER_HOST = `unix://${socketPath}`;
    runCheckedMock.mockResolvedValue(okResult());
    runMock.mockResolvedValue(okResult("cli-exec-out\n"));

    const socketProfiler = createTestProfiler();
    socketProfiler.startBody();
    const fastClient = createComposeClient(target, { profiler: socketProfiler });

    await fastClient.exec("web", ["echo", "hi"]);
    await fastClient.logs("web");
    await fastClient.url("web", 80); // Must record 1 inspect, not 2 (url + internal port).
    await fastClient.restart("web");
    await fastClient.waitForHealthy("web"); // Must record 1 waitFor and NOT inflate inspect count.
    await fastClient.waitForLogs("web", "ready-line"); // Must record 1 waitFor and NOT inflate logs count.
    socketProfiler.finish();

    const fastReport = socketProfiler.toReport();
    expect(fastReport.operations.exec?.count).toBe(1);
    expect(fastReport.operations.logs?.count).toBe(1);
    expect(fastReport.operations.inspect?.count).toBe(1);
    expect(fastReport.operations.lifecycle?.count).toBe(1);
    expect(fastReport.operations.waitFor?.count).toBe(2);
    expect(fastReport.waits.map((w) => w.describe)).toEqual([
      'service "web" to become healthy',
      'logs of "web" matching ready-line',
    ]);

    // CLI fallback path (remote DOCKER_HOST) records the exact same operation groups.
    process.env.DOCKER_HOST = "tcp://127.0.0.1:2375";
    runCheckedMock.mockResolvedValueOnce(okResult("cli-logs\n"));
    runCheckedMock.mockResolvedValueOnce(okResult());

    const cliProfiler = createTestProfiler();
    cliProfiler.startBody();
    const cliClient = createComposeClient(target, { profiler: cliProfiler });

    await cliClient.exec("web", ["echo", "fallback"]);
    await cliClient.logs("web");
    await cliClient.stop("web");
    cliProfiler.finish();

    const cliReport = cliProfiler.toReport();
    expect(cliReport.operations.exec?.count).toBe(1);
    expect(cliReport.operations.logs?.count).toBe(1);
    expect(cliReport.operations.lifecycle?.count).toBe(1);
  });
});

describe("ComposeClient multi-service waitForHealthy", () => {
  it("batches multiple services into one Engine socket lookup per poll and records one profiled wait", async () => {
    let polls = 0;
    const { socketPath, requests } = await startMockEngine({
      getContainers: () => {
        polls += 1;
        return [
          { id: "cid-db", service: "db", state: "running", health: polls >= 2 ? "healthy" : "starting" },
          { id: "cid-cache", service: "cache", state: "running" },
          { id: "cid-api", service: "api", state: "running", health: polls >= 3 ? "healthy" : "starting" },
        ];
      },
    });

    process.env.DOCKER_HOST = `unix://${socketPath}`;
    const profiler = createTestProfiler();
    profiler.startBody();
    const compose = createComposeClient(target, { profiler });

    const containers = await compose.waitForHealthy(["db", "cache", "api", "db"], { intervalMs: 5, timeoutMs: 2_000 });
    profiler.finish();

    expect(containers.map((c) => c.service)).toEqual(["db", "cache", "api", "db"]);
    expect(containers.map((c) => c.id)).toEqual(["cid-db", "cid-cache", "cid-api", "cid-db"]);

    // Exactly 1 GET /containers/json per poll tick (3 ticks total), zero per-container inspects or CLI calls.
    expect(polls).toBe(3);
    expect(requests).toEqual(["GET /containers/json", "GET /containers/json", "GET /containers/json"]);
    expect(runCheckedMock).not.toHaveBeenCalled();

    const report = profiler.toReport();
    expect(report.operations.waitFor?.count).toBe(1);
    expect(report.operations.inspect).toBeUndefined();
    expect(report.waits.map((w) => w.describe)).toEqual(['services "db", "cache", "api" to become healthy']);
  });

  it("batches multiple services into one docker compose ps call per poll on CLI fallback", async () => {
    process.env.DOCKER_HOST = "tcp://127.0.0.1:2375";
    runCheckedMock
      .mockResolvedValueOnce(
        okResult(
          [
            JSON.stringify({
              ID: "cli-db",
              Name: "demo-db-1",
              Service: "db",
              State: "running",
              Status: "Up 1s (healthy)",
              Health: "healthy",
            }),
            JSON.stringify({
              ID: "cli-api",
              Name: "demo-api-1",
              Service: "api",
              State: "running",
              Status: "Up 1s (health: starting)",
              Health: "starting",
            }),
          ].join("\n")
        )
      )
      .mockResolvedValueOnce(
        okResult(
          [
            JSON.stringify({
              ID: "cli-db",
              Name: "demo-db-1",
              Service: "db",
              State: "running",
              Status: "Up 2s (healthy)",
              Health: "healthy",
            }),
            JSON.stringify({
              ID: "cli-api",
              Name: "demo-api-1",
              Service: "api",
              State: "running",
              Status: "Up 2s (healthy)",
              Health: "healthy",
            }),
          ].join("\n")
        )
      );

    const compose = createComposeClient(target);
    const [db, api] = await compose.waitForHealthy(["db", "api"], { intervalMs: 5, timeoutMs: 2_000 });

    expect(db).toMatchObject({ id: "cli-db", service: "db", health: "healthy" });
    expect(api).toMatchObject({ id: "cli-api", service: "api", health: "healthy" });
    expect(runCheckedMock).toHaveBeenCalledTimes(2);
    expect(runCheckedMock.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(["ps", "--format", "json", "--all", "db", "api"])
    );
  });

  it("fails immediately when any service becomes unhealthy or exits even if others are still starting", async () => {
    const { socketPath, requests } = await startMockEngine({
      getContainers: () => [
        { id: "cid-db", service: "db", state: "running", health: "starting" },
        { id: "cid-api", service: "api", state: "running", health: "unhealthy" },
      ],
    });
    process.env.DOCKER_HOST = `unix://${socketPath}`;
    const compose = createComposeClient(target);

    await expect(compose.waitForHealthy(["db", "api"], { intervalMs: 5, timeoutMs: 2_000 })).rejects.toThrow(
      /Service "api" became unhealthy/
    );
    expect(requests).toEqual(["GET /containers/json"]);
  });

  it("fails immediately when a service exits while another is still starting", async () => {
    const { socketPath } = await startMockEngine({
      getContainers: () => [
        { id: "cid-db", service: "db", state: "running", health: "starting" },
        { id: "cid-worker", service: "worker", state: "exited", exitCode: 137 },
      ],
    });
    process.env.DOCKER_HOST = `unix://${socketPath}`;
    const compose = createComposeClient(target);

    await expect(compose.waitForHealthy(["db", "worker"], { intervalMs: 5, timeoutMs: 2_000 })).rejects.toThrow(
      /Service "worker" terminated while waiting for health \(state=exited, exitCode=137/
    );
  });

  it("reports only non-healthy services and their last states on WaitTimeoutError", async () => {
    const { socketPath } = await startMockEngine({
      getContainers: () => [
        { id: "cid-db", service: "db", state: "running", health: "healthy" },
        { id: "cid-cache", service: "cache", state: "running", health: "starting" },
      ],
    });
    process.env.DOCKER_HOST = `unix://${socketPath}`;
    const compose = createComposeClient(target);

    let caught: unknown;
    try {
      await compose.waitForHealthy(["db", "cache", "api"], { intervalMs: 5, timeoutMs: 25 });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(WaitTimeoutError);
    const timeoutError = caught as WaitTimeoutError;
    expect(timeoutError.lastState).toEqual({
      cache: {
        name: "demo-cache-1",
        service: "cache",
        state: "running",
        status: "Up 5s (health: starting)",
        health: "starting",
      },
      api: null,
    });
    expect(timeoutError.message).toContain('"cache"');
    expect(timeoutError.message).toContain('"api":null');
    expect(Object.keys(timeoutError.lastState as Record<string, unknown>)).toEqual(["cache", "api"]);
  });

  it("handles empty and single-element arrays cleanly and starts fast with default backoff", async () => {
    let healthyAt = 0;
    const { socketPath, requests } = await startMockEngine({
      getContainers: () => [
        {
          id: "cid-web",
          service: "web",
          state: "running",
          health: Date.now() >= healthyAt ? "healthy" : "starting",
        },
      ],
    });
    process.env.DOCKER_HOST = `unix://${socketPath}`;
    const compose = createComposeClient(target);

    // Empty array returns immediately without touching Docker.
    expect(await compose.waitForHealthy([])).toEqual([]);
    expect(requests).toEqual([]);

    // Warm cache, then single-element array uses cached-ID inspect rather than listing /containers/json.
    await compose.ps();
    requests.length = 0;
    const startedAt = Date.now();
    healthyAt = startedAt + 80;
    const [web] = await compose.waitForHealthy(["web"], { timeoutMs: 2_000 });
    const elapsedMs = Date.now() - startedAt;

    expect(web).toMatchObject({ id: "cid-web", service: "web", health: "healthy" });
    expect(requests.every((r) => r === "GET /containers/cid-web/json")).toBe(true);
    // Default backoff starts at 100ms instead of the old 500ms flat interval.
    expect(elapsedMs).toBeLessThan(350);
  });
});
