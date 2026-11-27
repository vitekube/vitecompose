import { rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect } from "vitest";

import { run, runChecked } from "../src/core/index.ts";
import { test } from "../src/index.ts";
import { createStackStateStore } from "../src/stack/state.ts";

const vitestBin = resolve(import.meta.dirname, "../node_modules/.bin/vitest");
const simpleFixtureDir = resolve(import.meta.dirname, "fixtures/simple");
const buildFixtureDir = resolve(import.meta.dirname, "fixtures/build-stage");

const listProjectContainers = async (projectName: string): Promise<string[]> => {
  const { stdout } = await runChecked(
    "docker",
    ["ps", "-aq", "--filter", `label=com.docker.compose.project=${projectName}`],
    { timeoutMs: 30_000 }
  );
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
};

const composeDown = async (projectName: string, cwd: string): Promise<void> => {
  await run("docker", ["compose", "-p", projectName, "down", "--volumes", "--remove-orphans"], {
    cwd,
    timeoutMs: 60_000,
  });
};

describe("stack lifecycle contracts", () => {
  test("refuses a foreign Compose project that lacks vitecompose ownership labels", async ({ scope }) => {
    const project = "vitecompose-e2e-foreign";
    scope.defer(async () => {
      await composeDown(project, simpleFixtureDir);
      await rm(join(tmpdir(), "vitecompose", project), { recursive: true, force: true });
    });

    await runChecked("docker", ["compose", "-p", project, "up", "-d"], {
      cwd: simpleFixtureDir,
      timeoutMs: 120_000,
    });
    const beforeIds = await listProjectContainers(project);
    expect(beforeIds.length).toBeGreaterThan(0);

    const result = await run(vitestBin, ["run", "--config", "vitest.config.ts"], {
      cwd: simpleFixtureDir,
      timeoutMs: 60_000,
      env: { ...process.env, VITECOMPOSE_PROJECT: project },
    });

    const combined = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(combined).toContain("was not created by vitecompose");
    // The foreign container must remain untouched.
    expect(await listProjectContainers(project)).toEqual(beforeIds);
  });

  test("rejects concurrent runs on a live lock and recovers a stale lock", async ({ scope }) => {
    const project = "vitecompose-e2e-lock";
    const stateDir = join(tmpdir(), "vitecompose", project);
    scope.defer(async () => {
      await composeDown(project, simpleFixtureDir);
      await rm(stateDir, { recursive: true, force: true });
    });

    const store = createStackStateStore(stateDir);
    await store.initialize("vitecompose", "fresh");
    await store.acquireLock(
      { holder: "active-holder", hostname: hostname(), pid: process.pid, expiresAt: Date.now() + 60_000 },
      () => false
    );

    const blocked = await run(vitestBin, ["run", "--config", "vitest.config.ts"], {
      cwd: simpleFixtureDir,
      timeoutMs: 60_000,
      env: { ...process.env, VITECOMPOSE_PROJECT: project },
    });
    expect(blocked.status).not.toBe(0);
    expect(`${blocked.stdout}\n${blocked.stderr}`).toContain(`in use by process ${process.pid}`);

    // Replace with an expired stale lock and verify the next run recovers cleanly.
    await store.releaseLock("active-holder");
    await store.acquireLock(
      { holder: "stale-holder", hostname: hostname(), pid: 999_999_999, expiresAt: Date.now() - 10_000 },
      () => false
    );

    const recovered = await run(vitestBin, ["run", "--config", "vitest.config.ts"], {
      cwd: simpleFixtureDir,
      timeoutMs: 120_000,
      env: { ...process.env, VITECOMPOSE_PROJECT: project },
    });
    expect(recovered.status).toBe(0);
    expect(await listProjectContainers(project)).toEqual([]);
  });

  test("VITECOMPOSE_KEEP_ON_FAILURE keeps a failed fresh stack and the next run replaces it", async ({ scope }) => {
    const project = "vitecompose-e2e-keep";
    const stateDir = join(tmpdir(), "vitecompose", project);
    scope.defer(async () => {
      await composeDown(project, simpleFixtureDir);
      await rm(stateDir, { recursive: true, force: true });
    });

    const failed = await run(vitestBin, ["run", "--config", "vitest.config.ts"], {
      cwd: simpleFixtureDir,
      timeoutMs: 120_000,
      env: {
        ...process.env,
        VITECOMPOSE_PROJECT: project,
        VITECOMPOSE_KEEP_ON_FAILURE: "1",
        FAIL_TEST: "1",
      },
    });

    expect(failed.status).not.toBe(0);
    expect(failed.stdout).toContain(`kept stack ${project} because a test failed`);
    expect((await listProjectContainers(project)).length).toBeGreaterThan(0);

    const next = await run(vitestBin, ["run", "--config", "vitest.config.ts"], {
      cwd: simpleFixtureDir,
      timeoutMs: 120_000,
      env: {
        ...process.env,
        VITECOMPOSE_PROJECT: project,
      },
    });

    expect(next.status).toBe(0);
    expect(next.stdout).toContain(`replacing Compose stack ${project}`);
    expect(await listProjectContainers(project)).toEqual([]);
  });

  test("supports Compose build stages without environment.images and honors VITECOMPOSE_REBUILD=1", async ({
    scope,
  }) => {
    const project = "vitecompose-e2e-rebuild";
    const stateDir = join(tmpdir(), "vitecompose", project);
    scope.defer(async () => {
      await composeDown(project, buildFixtureDir);
      await rm(stateDir, { recursive: true, force: true });
    });

    const first = await run(vitestBin, ["run", "--config", "vitest.config.ts"], {
      cwd: buildFixtureDir,
      timeoutMs: 120_000,
      env: { ...process.env, VITECOMPOSE_PROJECT: project },
    });
    expect(first.status).toBe(0);
    expect(first.stdout).toContain("stage app: running");

    const second = await run(vitestBin, ["run", "--config", "vitest.config.ts"], {
      cwd: buildFixtureDir,
      timeoutMs: 120_000,
      env: { ...process.env, VITECOMPOSE_PROJECT: project },
    });
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("stage app: skipped");

    const rebuilt = await run(vitestBin, ["run", "--config", "vitest.config.ts"], {
      cwd: buildFixtureDir,
      timeoutMs: 120_000,
      env: { ...process.env, VITECOMPOSE_PROJECT: project, VITECOMPOSE_REBUILD: "1" },
    });
    expect(rebuilt.status).toBe(0);
    expect(rebuilt.stdout).toContain("stage app: running, because a rebuild was requested");

    // Deleting containers externally while leaving state.json intact must invalidate stale fingerprints and rerun stages.
    await composeDown(project, buildFixtureDir);
    const afterExternalDown = await run(vitestBin, ["run", "--config", "vitest.config.ts"], {
      cwd: buildFixtureDir,
      timeoutMs: 120_000,
      env: { ...process.env, VITECOMPOSE_PROJECT: project },
    });
    expect(afterExternalDown.status).toBe(0);
    expect(afterExternalDown.stdout).toContain("stage app: running");
  });

  test("RequireMatchingTests fails when -t matches no tests", async ({ scope }) => {
    const project = "vitecompose-e2e-filter";
    scope.defer(async () => {
      await composeDown(project, simpleFixtureDir);
      await rm(join(tmpdir(), "vitecompose", project), { recursive: true, force: true });
    });

    const result = await run(vitestBin, ["run", "--config", "vitest.config.ts", "-t", "no-such-test-name-xyz"], {
      cwd: simpleFixtureDir,
      timeoutMs: 120_000,
      env: { ...process.env, VITECOMPOSE_PROJECT: project },
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no test matched the name filter");
  });
});
