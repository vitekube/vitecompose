import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ComposeClient, ComposeContainer, ComposeTarget } from "../core/compose.ts";
import { createStackStateStore } from "../stack/state.ts";
import { prepareEnvironment, type EnvironmentSpec } from "./environment.ts";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

const makeContainer = (service: string, state: ComposeContainer["state"] = "running"): ComposeContainer => ({
  id: `cid-${service}`,
  name: `demo-${service}-1`,
  service,
  state,
  status: state === "running" ? "Up 2s (healthy)" : "Exited (0)",
  health: state === "running" ? "healthy" : "",
  exitCode: 0,
  publishers: [],
});

const createWorkspace = async () => {
  const dir = await mkdtemp(join(tmpdir(), "vc-env-test-"));
  cleanupDirs.push(dir);
  const composeFile = join(dir, "docker-compose.yaml");
  await writeFile(composeFile, "services:\n  db: {}\n  cache: {}\n  api: {}\n", "utf8");
  const stateDir = join(dir, "state");
  const store = createStackStateStore(stateDir);
  await store.initialize("vitecompose", "reuse");
  const target: ComposeTarget = {
    projectName: "demo",
    composeFiles: [composeFile],
    cwd: dir,
  };
  return { dir, composeFile, store, target };
};

describe("prepareEnvironment parallel stage waits", () => {
  it("waits for all stage target services in one batched waitForHealthy call", async () => {
    const { dir, composeFile, store, target } = await createWorkspace();
    const upCalls: Array<{ services?: readonly string[] }> = [];
    const waitCalls: Array<string | readonly string[]> = [];

    const serviceDelaysMs: Record<string, number> = { db: 50, cache: 70, api: 80 };
    const waitForHealthy = vi.fn(async (services: string | readonly string[]) => {
      waitCalls.push(services);
      if (typeof services === "string") {
        await delay(serviceDelaysMs[services] ?? 10);
        return makeContainer(services);
      }
      await delay(Math.max(0, ...services.map((service) => serviceDelaysMs[service] ?? 10)));
      return services.map((service) => makeContainer(service));
    });

    const compose = {
      target,
      rootDir: dir,
      ps: vi.fn(async () => []),
      up: vi.fn(async (opts: { services?: readonly string[] } = {}) => {
        upCalls.push(opts);
      }),
      waitForHealthy,
    } as unknown as ComposeClient;

    const spec: EnvironmentSpec = {
      stages: [
        { name: "stack", services: ["db", "cache", "api"] },
        { name: "no-wait", dependsOn: ["stack"], services: ["api"], waitFor: [] },
      ],
    };

    const startedAt = Date.now();
    await prepareEnvironment(spec, {
      vitestRoot: dir,
      compose,
      target,
      userComposeFiles: [composeFile],
      store,
      log: () => {},
    });
    const elapsedMs = Date.now() - startedAt;

    expect(upCalls.map((call) => call.services)).toEqual([["db", "cache", "api"], ["api"]]);
    // Only the first stage calls waitForHealthy once with all 3 services; explicit waitFor: [] skips waiting.
    expect(waitCalls).toEqual([["db", "cache", "api"]]);
    // Parallel wait should finish around the slowest service (~80ms), well under the serial sum (200ms).
    expect(elapsedMs).toBeLessThan(180);
  });

  it("batches stopped-service recovery health waits into a single waitForHealthy call", async () => {
    const { dir, composeFile, store, target } = await createWorkspace();
    const waitCalls: Array<string | readonly string[]> = [];
    const upCalls: Array<{ services?: readonly string[] }> = [];

    let containers: ComposeContainer[] = [];
    const compose = {
      target,
      rootDir: dir,
      ps: vi.fn(async () => containers),
      up: vi.fn(async (opts: { services?: readonly string[] } = {}) => {
        upCalls.push(opts);
      }),
      waitForHealthy: vi.fn(async (services: string | readonly string[]) => {
        waitCalls.push(services);
        return typeof services === "string"
          ? makeContainer(services)
          : services.map((service) => makeContainer(service));
      }),
    } as unknown as ComposeClient;

    const spec: EnvironmentSpec = {
      stages: [{ name: "core", services: ["db", "cache", "api"], waitFor: ["db", "cache", "api"] }],
    };

    // First run records the stage fingerprint.
    await prepareEnvironment(spec, {
      vitestRoot: dir,
      compose,
      target,
      userComposeFiles: [composeFile],
      store,
      log: () => {},
    });
    upCalls.length = 0;
    waitCalls.length = 0;

    // Second run sees db still running, while cache and api were stopped externally.
    containers = [makeContainer("db", "running"), makeContainer("cache", "exited"), makeContainer("api", "exited")];

    await prepareEnvironment(spec, {
      vitestRoot: dir,
      compose,
      target,
      userComposeFiles: [composeFile],
      store,
      log: () => {},
    });

    expect(upCalls.map((call) => call.services)).toEqual([["cache", "api"]]);
    expect(waitCalls).toEqual([["db", "cache", "api"]]);
  });
});
