import { describe, expect, inject } from "vitest";

import { CommandCanceledError, createComposeClient, runChecked } from "../src/core/index.ts";
import { test } from "../src/index.ts";

describe("global setup and ports", () => {
  test("a URL provided by global setup reaches tests", async () => {
    const response = await fetch(inject("sharedWebUrl"));

    expect(response.status).toBe(200);
  });

  test("port and url resolve ephemeral host bindings to 127.0.0.1", async ({ compose }) => {
    const binding = await compose.port("web", 80);
    const url = await compose.url("web", 80, { path: "/" });

    expect(binding.host).toBe("127.0.0.1");
    expect(binding.port).toBeGreaterThan(0);
    expect(url).toBe(`http://127.0.0.1:${binding.port}/`);
    expect((await fetch(url)).status).toBe(200);
  });

  test("inspect and custom matchers reflect running and healthy containers", async ({ compose }) => {
    const web = await compose.inspect("web");
    const worker = await compose.inspect("worker");

    expect(web).toBeContainerRunning();
    expect(web).toBeContainerHealthy();
    expect(worker).toBeContainerRunning();
    // Services without a Docker HEALTHCHECK still count as healthy once running.
    expect(worker).toBeContainerHealthy();
  });

  test("waitForHealthy accepts a list of services and waits for them together", async ({ compose }) => {
    const [web, worker] = await compose.waitForHealthy(["web", "worker"]);

    expect(web).toBeContainerHealthy();
    expect(worker).toBeContainerHealthy();
    expect(web.service).toBe("web");
    expect(worker.service).toBe("worker");
  });
});

describe("exec, run, logs and exit waits", () => {
  test("exec keeps the exit status and exact bytes", async ({ compose }) => {
    const bytes = Buffer.from([0xff, 0x00, 0x0a, 0x20, 0x0a]);

    const echoed = await compose.exec("worker", ["cat"], { input: bytes });
    const failed = await compose.exec("worker", ["sh", "-c", "exit 4"]);

    expect(echoed.status).toBe(0);
    expect([...echoed.stdoutBytes]).toEqual([...bytes]);
    expect(failed.status).toBe(4);
  });

  test("exec forwards env, workdir, user, and separates stdout from stderr", async ({ compose }) => {
    const result = await compose.exec(
      "worker",
      ["sh", "-c", 'printf "%s|%s|%s\\n" "$(pwd)" "$(id -un)" "$GREETING"; echo "err-line" >&2; exit 7'],
      {
        workdir: "/tmp",
        user: "nobody",
        env: { GREETING: "hello=world" },
      }
    );

    expect(result.status).toBe(7);
    expect(result.stdout).toBe("/tmp|nobody|hello=world\n");
    expect(result.stderr).toBe("err-line\n");
  });

  test("recreating a service invalidates cached container IDs for inspect, exec, and logs", async ({ compose }) => {
    const before = await compose.inspect("worker");
    expect(before?.id).toBeTruthy();

    // Kill first so `up --force-recreate` does not wait 10s for `sleep 600` to ignore SIGTERM.
    await compose.kill("worker");
    await compose.up({ services: ["worker"], forceRecreate: true });
    const after = await compose.waitForRunning("worker");

    expect(after.id).toBeTruthy();
    expect(after.id).not.toBe(before!.id);

    const execResult = await compose.exec("worker", ["echo", "fresh-container"]);
    expect(execResult.status).toBe(0);
    expect(execResult.stdout).toBe("fresh-container\n");

    const logText = await compose.waitForLogs("worker", "worker-ready");
    expect(logText).toContain("worker-booted");
  });

  test("logs and waitForLogs observe container output", async ({ compose }) => {
    const text = await compose.waitForLogs("worker", ["worker-booted", /worker-ready/]);

    expect(text).toContain("worker-booted");
    expect(text).toContain("worker-ready");

    // RFC3339 `since` must be accepted on the Engine fast path (converted to unix seconds).
    const sinceLogs = await compose.logs("worker", { since: "2020-01-01T00:00:00Z" });
    expect(sinceLogs).toContain("worker-booted");
  });

  test("run executes a one-off profiled service and waitForExit observes exited containers", async ({ compose }) => {
    const result = await compose.run("oneshot");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("job-complete");

    await compose.up({ services: ["oneshot"], profiles: ["jobs"], forceRecreate: true });
    const exited = await compose.waitForExit("oneshot");

    expect(exited).toHaveContainerState("exited");
    expect(exited).toHaveExitedWith(0);
  });
});

describe("temporary outages", () => {
  test("stopTemporarily stops gracefully and restores on dispose", async ({ compose }) => {
    {
      await using outage = await compose.stopTemporarily("web");
      expect(await compose.inspect("web")).toHaveContainerState("exited");
      await outage.restore();
      // Restoring twice is safe.
      await outage.restore();
    }

    expect(await compose.inspect("web")).toBeContainerHealthy();
    expect((await fetch(await compose.url("web", 80))).status).toBe(200);
  });

  test("stopTemporarily with kill sends SIGKILL and restores after a deliberate exception", async ({ compose }) => {
    await expect(
      (async () => {
        await using _outage = await compose.stopTemporarily("worker", { kill: true });
        expect(await compose.inspect("worker")).toHaveContainerState("exited");
        throw new Error("deliberate");
      })()
    ).rejects.toThrow("deliberate");

    expect(await compose.inspect("worker")).toBeContainerRunning();
  });

  test("pauseTemporarily pauses the container and unpauses on dispose", async ({ compose }) => {
    {
      await using _paused = await compose.pauseTemporarily("worker");
      expect(await compose.inspect("worker")).toHaveContainerState("paused");
    }

    expect(await compose.inspect("worker")).toBeContainerRunning();
  });

  test("a failed restoration reports the damage via onEnvironmentDamaged", async ({ compose, fileCompose, scope }) => {
    scope.defer(async () => {
      await fileCompose.up({ services: ["worker"], forceRecreate: true });
      await fileCompose.waitForRunning("worker");
    });

    const damage: string[] = [];
    const client = createComposeClient(compose.target, {
      rootDir: compose.rootDir,
      onEnvironmentDamaged: (reason) => {
        damage.push(reason);
      },
    });

    const outage = await client.stopTemporarily("worker", { kill: true, restoreTimeoutMs: 5_000 });
    const stopped = await compose.inspect("worker");
    expect(stopped?.id).toBeTruthy();
    await runChecked("docker", ["rm", "-f", stopped!.id], { timeoutMs: 30_000 });

    await expect(outage.restore()).rejects.toThrow();
    expect(damage).toHaveLength(1);
    expect(damage[0]).toContain("worker");
  });
});

describe("cancellation", () => {
  test("canceling a test's signal ends a running exec promptly", async ({ compose }) => {
    const controller = new AbortController();
    const canceled = createComposeClient(compose.target, { rootDir: compose.rootDir, signal: controller.signal });
    const startedAt = Date.now();
    setTimeout(() => controller.abort(), 150);

    await expect(canceled.exec("worker", ["sleep", "60"], { timeoutMs: 60_000 })).rejects.toThrow(CommandCanceledError);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });
});
