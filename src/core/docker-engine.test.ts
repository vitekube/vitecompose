import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  clearAllStackContainerCaches,
  createDockerEngineClient,
  createDockerStreamDemuxer,
  decodeDockerLogs,
  DockerSocketUnavailableError,
  getCachedContainerId,
  invalidateStackContainerCache,
  isSocketUnavailableError,
  resolveDockerSocketPath,
  toEngineSinceParam,
  type DockerContainerInspectRecord,
  type DockerContainerSummaryRecord,
} from "./docker-engine.ts";
import { CommandCanceledError, CommandTimeoutError } from "./process.ts";

/** Encodes a single Docker multiplexed stream frame (8-byte header + payload). */
const encodeFrame = (streamType: 0 | 1 | 2, payload: string | Buffer): Buffer => {
  const bytes = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(bytes.length, 4);
  return Buffer.concat([header, bytes]);
};

const cleanupDirs: string[] = [];
const activeServers: http.Server[] = [];
const activeSockets = new Set<Socket>();

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "vc-engine-"));
  cleanupDirs.push(dir);
  return dir;
};

const startMockDockerServer = async (
  handler: http.RequestListener,
  onUpgrade?: (req: http.IncomingMessage, socket: Socket, head: Buffer) => void
): Promise<{ socketPath: string; server: http.Server }> => {
  const dir = await makeTempDir();
  const socketPath = join(dir, "d.sock");
  const server = http.createServer(handler);
  if (onUpgrade) {
    server.on("upgrade", (req, socket: Socket, head) => {
      activeSockets.add(socket);
      socket.once("close", () => activeSockets.delete(socket));
      onUpgrade(req, socket, head);
    });
  }
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return { socketPath, server };
};

afterEach(async () => {
  clearAllStackContainerCaches();
  for (const socket of activeSockets) {
    socket.destroy();
  }
  activeSockets.clear();
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("resolveDockerSocketPath", () => {
  it("honors DOCKER_HOST for unix sockets and returns null for remote/non-unix hosts", () => {
    expect(resolveDockerSocketPath({ env: { DOCKER_HOST: "unix:///custom/docker.sock" } })).toBe("/custom/docker.sock");
    expect(resolveDockerSocketPath({ env: { DOCKER_HOST: "tcp://127.0.0.1:2375" } })).toBeNull();
    expect(resolveDockerSocketPath({ env: { DOCKER_HOST: "ssh://user@remote-host" } })).toBeNull();
    expect(resolveDockerSocketPath({ env: { DOCKER_HOST: "https://docker.example.com:2376" } })).toBeNull();
    expect(resolveDockerSocketPath({ env: { DOCKER_HOST: "npipe:////./pipe/docker_engine" } })).toBeNull();
    expect(resolveDockerSocketPath({ env: { DOCKER_HOST: "unix://" } })).toBeNull();
  });

  it("gives DOCKER_HOST precedence over DOCKER_CONTEXT", async () => {
    const configDir = await makeTempDir();
    const hash = createHash("sha256").update("orbstack").digest("hex");
    await mkdir(join(configDir, "contexts", "meta", hash), { recursive: true });
    await writeFile(
      join(configDir, "contexts", "meta", hash, "meta.json"),
      JSON.stringify({ Endpoints: { docker: { Host: "unix:///from/context.sock" } } })
    );

    expect(
      resolveDockerSocketPath({
        env: { DOCKER_HOST: "tcp://remote:2375", DOCKER_CONTEXT: "orbstack", DOCKER_CONFIG: configDir },
      })
    ).toBeNull();

    expect(
      resolveDockerSocketPath({
        env: { DOCKER_HOST: "unix:///from/env.sock", DOCKER_CONTEXT: "orbstack", DOCKER_CONFIG: configDir },
      })
    ).toBe("/from/env.sock");
  });

  it("resolves named context endpoints from DOCKER_CONTEXT and config.json currentContext", async () => {
    const configDir = await makeTempDir();
    const localHash = createHash("sha256").update("orbstack").digest("hex");
    const remoteHash = createHash("sha256").update("prod-ssh").digest("hex");

    await mkdir(join(configDir, "contexts", "meta", localHash), { recursive: true });
    await writeFile(
      join(configDir, "contexts", "meta", localHash, "meta.json"),
      JSON.stringify({ Endpoints: { docker: { Host: "unix:///Users/test/.orbstack/run/docker.sock" } } })
    );

    await mkdir(join(configDir, "contexts", "meta", remoteHash), { recursive: true });
    await writeFile(
      join(configDir, "contexts", "meta", remoteHash, "meta.json"),
      JSON.stringify({ Endpoints: { docker: { Host: "ssh://deploy@prod.example.com" } } })
    );

    await writeFile(join(configDir, "config.json"), JSON.stringify({ currentContext: "orbstack" }));

    // Reads currentContext from config.json when DOCKER_CONTEXT is unset.
    expect(resolveDockerSocketPath({ env: { DOCKER_CONFIG: configDir }, platform: "darwin" })).toBe(
      "/Users/test/.orbstack/run/docker.sock"
    );

    // DOCKER_CONTEXT overrides config.json currentContext; remote SSH context returns null.
    expect(
      resolveDockerSocketPath({ env: { DOCKER_CONFIG: configDir, DOCKER_CONTEXT: "prod-ssh" }, platform: "darwin" })
    ).toBeNull();

    // Unknown context falls back to null rather than silently using /var/run/docker.sock.
    expect(
      resolveDockerSocketPath({ env: { DOCKER_CONFIG: configDir, DOCKER_CONTEXT: "missing-ctx" }, platform: "linux" })
    ).toBeNull();
  });

  it("uses /var/run/docker.sock for default context on Unix and null on win32", async () => {
    const emptyConfig = await makeTempDir();
    expect(resolveDockerSocketPath({ env: { DOCKER_CONFIG: emptyConfig }, platform: "linux" })).toBe(
      "/var/run/docker.sock"
    );
    expect(resolveDockerSocketPath({ env: { DOCKER_CONFIG: emptyConfig }, platform: "darwin" })).toBe(
      "/var/run/docker.sock"
    );
    expect(resolveDockerSocketPath({ env: { DOCKER_CONFIG: emptyConfig }, platform: "win32" })).toBeNull();
  });
});

describe("Docker stream demuxing and log decoding", () => {
  it("demuxes fragmented headers, interleaved stdout/stderr, binary bytes, and empty frames", () => {
    const binaryPayload = Buffer.from([0xff, 0x00, 0x0a, 0x20, 0x0a]);
    const full = Buffer.concat([
      encodeFrame(1, "hello "),
      encodeFrame(2, "warn\n"),
      encodeFrame(1, Buffer.alloc(0)),
      encodeFrame(1, binaryPayload),
      encodeFrame(2, "err2"),
    ]);

    const demuxer = createDockerStreamDemuxer();
    // Feed 1 byte at a time to stress header/payload boundary splitting.
    for (let i = 0; i < full.length; i++) {
      demuxer.push(full.subarray(i, i + 1));
    }
    const result = demuxer.finish();

    expect(result.stdout).toEqual(Buffer.concat([Buffer.from("hello "), binaryPayload]));
    expect(result.stderr.toString("utf8")).toBe("warn\nerr2");
    expect(result.combined).toEqual(
      Buffer.concat([Buffer.from("hello "), Buffer.from("warn\n"), binaryPayload, Buffer.from("err2")])
    );
  });

  it("decodes multiplexed and raw TTY log streams correctly", () => {
    const muxed = Buffer.concat([encodeFrame(1, "line1\n"), encodeFrame(2, "line2\n")]);
    expect(decodeDockerLogs(muxed, "application/vnd.docker.multiplexed-stream")).toBe("line1\nline2\n");
    expect(decodeDockerLogs(muxed, undefined)).toBe("line1\nline2\n");

    const raw = Buffer.from("raw tty line\r\n", "utf8");
    expect(decodeDockerLogs(raw, "application/vnd.docker.raw-stream")).toBe("raw tty line\r\n");
    expect(decodeDockerLogs(raw, undefined, true)).toBe("raw tty line\r\n");
    expect(decodeDockerLogs(raw, undefined)).toBe("raw tty line\r\n");
  });

  it("converts numeric and RFC3339 since values to Engine unix seconds and rejects relative durations", () => {
    expect(toEngineSinceParam("1700000000")).toBe("1700000000");
    expect(toEngineSinceParam("1700000000.25")).toBe("1700000000.25");
    expect(toEngineSinceParam("2020-01-01T00:00:00Z")).toBe("1577836800");
    expect(toEngineSinceParam("2020-01-01")).toBe("1577836800");
    expect(toEngineSinceParam("2026-11-29T22:00:00.123456+01:00")).toBe("1795986000.123456");
    expect(toEngineSinceParam("2026-11-29T22:00:00+0100")).toBe("1795986000");
    expect(toEngineSinceParam("5m")).toBeNull();
    expect(toEngineSinceParam("1h30m")).toBeNull();
    expect(toEngineSinceParam("10s")).toBeNull();
  });
});

describe("DockerEngineClient over Unix socket", () => {
  it("lists project containers, caches container IDs, and avoids re-listing on warm inspect/logs", async () => {
    const requests: string[] = [];
    const containers: DockerContainerSummaryRecord[] = [
      {
        Id: "cid-web-2",
        Names: ["/demo-web-2"],
        Labels: {
          "com.docker.compose.project": "demo",
          "com.docker.compose.service": "web",
          "com.docker.compose.container-number": "2",
          "com.docker.compose.oneoff": "False",
        },
        State: "running",
        Status: "Up 5 seconds (healthy)",
      },
      {
        Id: "cid-web-1",
        Names: ["/demo-web-1"],
        Labels: {
          "com.docker.compose.project": "demo",
          "com.docker.compose.service": "web",
          "com.docker.compose.container-number": "1",
          "com.docker.compose.oneoff": "False",
        },
        State: "running",
        Status: "Up 5 seconds (healthy)",
        Ports: [{ IP: "0.0.0.0", PrivatePort: 80, PublicPort: 54321, Type: "tcp" }],
      },
      {
        Id: "cid-worker-1",
        Names: ["/demo-worker-1"],
        Labels: {
          "com.docker.compose.project": "demo",
          "com.docker.compose.service": "worker",
          "com.docker.compose.container-number": "1",
          "com.docker.compose.oneoff": "False",
        },
        State: "running",
        Status: "Up 5 seconds",
      },
      {
        Id: "cid-oneoff",
        Names: ["/demo-oneshot-run-1"],
        Labels: {
          "com.docker.compose.project": "demo",
          "com.docker.compose.service": "oneshot",
          "com.docker.compose.oneoff": "True",
        },
        State: "exited",
        Status: "Exited (0) 1 second ago",
      },
    ];

    const inspectRecords: Record<string, DockerContainerInspectRecord> = {
      "cid-web-1": {
        Id: "cid-web-1",
        Name: "/demo-web-1",
        State: { Status: "running", ExitCode: 0, Health: { Status: "healthy" } },
        Config: { Tty: false, Labels: { "com.docker.compose.service": "web" } },
        NetworkSettings: { Ports: { "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "54321" }] } },
      },
    };

    let observedLogsSince: string | null = null;
    const { socketPath } = await startMockDockerServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      requests.push(`${req.method} ${url.pathname}`);

      if (url.pathname === "/containers/json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(containers));
        return;
      }
      if (url.pathname === "/containers/cid-web-1/json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(inspectRecords["cid-web-1"]));
        return;
      }
      if (url.pathname === "/containers/cid-worker-1/logs") {
        expect(url.searchParams.get("tail")).toBe("25");
        expect(url.searchParams.get("timestamps")).toBe("1");
        observedLogsSince = url.searchParams.get("since");
        res.writeHead(200, { "Content-Type": "application/vnd.docker.multiplexed-stream" });
        res.end(Buffer.concat([encodeFrame(1, "boot\n"), encodeFrame(2, "ready\n")]));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ message: "not found" }));
    });

    const engine = createDockerEngineClient(socketPath);
    const reqOpts = { timeoutMs: 5_000, commandDescription: "test" };

    // 1. ps filters out oneoff containers and orders replica #1 first, populating cache.
    const listed = await engine.listProjectContainers("demo", reqOpts);
    expect(listed.map((c) => c.Id)).toEqual(["cid-web-1", "cid-worker-1", "cid-web-2"]);
    expect(getCachedContainerId(socketPath, "demo", "web")).toBe("cid-web-1");
    expect(getCachedContainerId(socketPath, "demo", "worker")).toBe("cid-worker-1");

    // 2. Warm inspect hits /containers/cid-web-1/json directly without calling /containers/json again.
    const inspected = await engine.inspectServiceContainer("demo", "web", reqOpts);
    expect(inspected?.Id).toBe("cid-web-1");

    // 3. Warm logs on a single-replica service converts RFC3339 `since` to numeric unix seconds.
    const logs = await engine.getServiceLogs("demo", "worker", {
      ...reqOpts,
      tailLines: 25,
      timestamps: true,
      since: "2020-01-01T00:00:00Z",
    });
    expect(logs).toBe("boot\nready\n");
    expect(observedLogsSince).toBe("1577836800");

    // 4. Scaled service (2 replicas) returns null from getServiceLogs so ComposeClient falls back to CLI.
    expect(await engine.getServiceLogs("demo", "web", reqOpts)).toBeNull();

    expect(requests).toEqual([
      "GET /containers/json",
      "GET /containers/cid-web-1/json",
      "GET /containers/cid-worker-1/logs",
    ]);

    // 5. Explicit cache invalidation clears cached ID so next inspect re-resolves via /containers/json.
    invalidateStackContainerCache("demo", ["web"]);
    expect(getCachedContainerId(socketPath, "demo", "web")).toBeUndefined();
    await engine.inspectServiceContainer("demo", "web", reqOpts);
    expect(requests).toEqual([
      "GET /containers/json",
      "GET /containers/cid-web-1/json",
      "GET /containers/cid-worker-1/logs",
      "GET /containers/json",
      "GET /containers/cid-web-1/json",
    ]);
  });

  it("recovers automatically when a cached container ID is deleted or recreated externally (HTTP 404)", async () => {
    let activeId = "cid-old";
    const { socketPath } = await startMockDockerServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/containers/json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            {
              Id: activeId,
              Names: ["/demo-worker-1"],
              Labels: { "com.docker.compose.project": "demo", "com.docker.compose.service": "worker" },
              State: "running",
              Status: "Up",
            },
          ])
        );
        return;
      }
      if (url.pathname === `/containers/${activeId}/json`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            Id: activeId,
            Name: "/demo-worker-1",
            State: { Status: "running", ExitCode: 0 },
            Config: { Labels: { "com.docker.compose.service": "worker" } },
          })
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "No such container" }));
    });

    const engine = createDockerEngineClient(socketPath);
    const reqOpts = { timeoutMs: 5_000, commandDescription: "inspect worker" };

    expect((await engine.inspectServiceContainer("demo", "worker", reqOpts))?.Id).toBe("cid-old");
    expect(getCachedContainerId(socketPath, "demo", "worker")).toBe("cid-old");

    // Simulate external container recreation without going through ComposeClient.
    activeId = "cid-new";
    expect((await engine.inspectServiceContainer("demo", "worker", reqOpts))?.Id).toBe("cid-new");
    expect(getCachedContainerId(socketPath, "demo", "worker")).toBe("cid-new");
  });

  it("executes commands over HTTP 101 upgrade hijack with stdin, env, workdir, user, stderr, and exit code", async () => {
    let createdPayload: Record<string, unknown> | undefined;
    let receivedStdin = Buffer.alloc(0);
    let inspectCalls = 0;

    const { socketPath } = await startMockDockerServer(
      (req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          if (url.pathname === "/containers/json") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify([
                {
                  Id: "cid-worker",
                  Names: ["/demo-worker-1"],
                  Labels: { "com.docker.compose.project": "demo", "com.docker.compose.service": "worker" },
                  State: "running",
                },
              ])
            );
            return;
          }
          if (req.method === "POST" && url.pathname === "/containers/cid-worker/exec") {
            createdPayload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ Id: "exec-42" }));
            return;
          }
          if (req.method === "GET" && url.pathname === "/exec/exec-42/json") {
            inspectCalls++;
            res.writeHead(200, { "Content-Type": "application/json" });
            // First poll reports Running: true to verify polling until exit code settles.
            res.end(
              JSON.stringify(inspectCalls === 1 ? { Running: true, ExitCode: 0 } : { Running: false, ExitCode: 7 })
            );
            return;
          }
          res.writeHead(404);
          res.end();
        });
      },
      (req, socket) => {
        expect(req.url).toBe("/exec/exec-42/start");
        // Send HTTP 101 Switching Protocols plus an initial stdout frame immediately in the same write (tests `head`).
        const initialFrame = encodeFrame(1, Buffer.from([0x01, 0x02]));
        socket.write(
          "HTTP/1.1 101 UPGRADED\r\n" +
            "Content-Type: application/vnd.docker.multiplexed-stream\r\n" +
            "Connection: Upgrade\r\n" +
            "Upgrade: tcp\r\n\r\n"
        );
        socket.write(initialFrame);

        const stdinChunks: Buffer[] = [];
        socket.on("data", (chunk: Buffer) => stdinChunks.push(chunk));
        socket.on("end", () => {
          receivedStdin = Buffer.concat(stdinChunks);
          socket.write(encodeFrame(1, receivedStdin));
          socket.write(encodeFrame(2, "err-msg\n"));
          socket.end();
        });
      }
    );

    const engine = createDockerEngineClient(socketPath);
    const input = Buffer.from([0xff, 0x00, 0x0a, 0x41]);
    const result = await engine.execInService("demo", "worker", ["cat"], {
      timeoutMs: 5_000,
      commandDescription: "compose exec worker cat",
      user: "nobody",
      workdir: "/tmp",
      env: { TOKEN: "abc=123" },
      input,
    });

    expect(createdPayload).toEqual({
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Cmd: ["cat"],
      Env: ["TOKEN=abc=123"],
      WorkingDir: "/tmp",
      User: "nobody",
    });
    expect([...receivedStdin]).toEqual([...input]);
    expect(result).not.toBeNull();
    expect(result!.status).toBe(7);
    expect(result!.signal).toBeNull();
    expect([...result!.stdoutBytes]).toEqual([0x01, 0x02, ...input]);
    expect(result!.stderr).toBe("err-msg\n");
    expect(inspectCalls).toBe(2);
  });

  it("cancels and times out a hung exec promptly while respecting private mode", async () => {
    const { socketPath } = await startMockDockerServer(
      (req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname === "/containers/json") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify([
              {
                Id: "cid-worker",
                Names: ["/demo-worker-1"],
                Labels: { "com.docker.compose.project": "demo", "com.docker.compose.service": "worker" },
                State: "running",
              },
            ])
          );
          return;
        }
        if (req.method === "POST" && url.pathname === "/containers/cid-worker/exec") {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ Id: "exec-hung" }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
      (_req, socket) => {
        socket.write(
          "HTTP/1.1 101 UPGRADED\r\n" +
            "Content-Type: application/vnd.docker.multiplexed-stream\r\n" +
            "Connection: Upgrade\r\n" +
            "Upgrade: tcp\r\n\r\n"
        );
        // Intentionally never end the socket.
      }
    );

    const engine = createDockerEngineClient(socketPath);

    // AbortSignal cancellation
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    const cancelErr = await engine
      .execInService("demo", "worker", ["sleep", "60"], {
        timeoutMs: 10_000,
        signal: controller.signal,
        private: true,
        commandDescription: "compose exec worker super-secret-token",
      })
      .catch((error: unknown) => error);
    expect(cancelErr).toBeInstanceOf(CommandCanceledError);
    expect(String(cancelErr)).not.toContain("super-secret-token");

    // Timeout expiration
    const timeoutErr = await engine
      .execInService("demo", "worker", ["sleep", "60"], {
        timeoutMs: 60,
        private: true,
        commandDescription: "compose exec worker another-secret",
      })
      .catch((error: unknown) => error);
    expect(timeoutErr).toBeInstanceOf(CommandTimeoutError);
    expect(String(timeoutErr)).toContain("60ms");
    expect(String(timeoutErr)).not.toContain("another-secret");
  });

  it("throws DockerSocketUnavailableError when the Unix socket does not exist", async () => {
    const dir = await makeTempDir();
    const engine = createDockerEngineClient(join(dir, "missing.sock"));
    const error = await engine
      .listProjectContainers("demo", { timeoutMs: 2_000, commandDescription: "compose ps" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(DockerSocketUnavailableError);
    expect(isSocketUnavailableError(error)).toBe(true);
  });
});
