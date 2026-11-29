import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect } from "vitest";

import { run, runChecked } from "../src/core/index.ts";
import { test } from "../src/index.ts";
import { createStackStateStore } from "../src/stack/state.ts";

const vitestBin = resolve(import.meta.dirname, "../node_modules/.bin/vitest");
const poolFixtureDir = resolve(import.meta.dirname, "fixtures/pool");

type FileReport = { project: string; poolId: string; member: number };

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

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false
  );

const memberNames = (project: string): string[] => [`${project}-w1`, `${project}-w2`];

/** Runs the pool fixture and returns which stack each file reported. */
const runPool = async (project: string, env: Record<string, string> = {}, args: string[] = []) => {
  const reportDir = await mkdtemp(join(tmpdir(), "vitecompose-pool-report-"));
  try {
    const { VITECOMPOSE_PROFILE: _ignored, ...baseEnv } = process.env;
    const result = await run(vitestBin, ["run", "--config", "vitest.config.ts", ...args], {
      cwd: poolFixtureDir,
      timeoutMs: 180_000,
      env: { ...baseEnv, VITECOMPOSE_PROJECT: project, POOL_REPORT_DIR: reportDir, ...env },
    });
    const read = async (file: string): Promise<FileReport | undefined> =>
      JSON.parse(await readFile(join(reportDir, `${file}.json`), "utf8").catch(() => "null")) ?? undefined;
    return { ...result, combined: `${result.stdout}\n${result.stderr}`, a: await read("a"), b: await read("b") };
  } finally {
    await rm(reportDir, { recursive: true, force: true });
  }
};

const cleanUp = async (project: string): Promise<void> => {
  for (const name of memberNames(project)) {
    await run("docker", ["compose", "-p", name, "down", "--volumes", "--remove-orphans"], {
      cwd: poolFixtureDir,
      timeoutMs: 60_000,
    });
    await rm(join(tmpdir(), "vitecompose", name), { recursive: true, force: true });
  }
};

describe("stack pools", () => {
  test("refuses more workers than pool stacks before starting anything", async () => {
    const project = "vitecompose-e2e-pool";
    const result = await runPool(project, {}, ["--maxWorkers=3"]);
    expect(result.status).not.toBe(0);
    expect(result.combined).toContain("Set `maxWorkers: 2`");
    for (const name of memberNames(project)) {
      expect(await listProjectContainers(name)).toEqual([]);
    }
  });

  test("runs files in parallel, each on its own stack, and reuses every member", async ({ scope }) => {
    const project = "vitecompose-e2e-pool";
    scope.defer(() => cleanUp(project));

    // The fixture's barrier fails unless both files run at the same time.
    const first = await runPool(project, { FIXTURE_REUSE: "1" });
    expect(first.status, first.combined).toBe(0);
    expect(first.a && first.b).toBeTruthy();
    expect(first.a!.project).not.toBe(first.b!.project);
    expect([first.a!.project, first.b!.project].toSorted()).toEqual(memberNames(project));
    // Each worker's setup values come from its own stack.
    for (const report of [first.a!, first.b!]) {
      expect(report.project).toBe(`${project}-w${report.poolId}`);
      expect(report.member).toBe(Number(report.poolId));
    }

    for (const name of memberNames(project)) {
      expect(await listProjectContainers(name)).not.toEqual([]);
      const state = await createStackStateStore(join(tmpdir(), "vitecompose", name)).read();
      expect(state?.lifecycle).toBe("reuse");
      expect(state?.lock).toBeUndefined();
    }
    // The plain name is never used by a pool.
    expect(await listProjectContainers(project)).toEqual([]);

    const idsBefore = await Promise.all(memberNames(project).map(listProjectContainers));
    expect(first.combined).not.toContain("Profile Summary");

    const second = await runPool(project, { FIXTURE_REUSE: "1", VITECOMPOSE_PROFILE: "1" });
    expect(second.status, second.combined).toBe(0);
    for (const name of memberNames(project)) {
      expect(second.combined).toContain(`reusing Compose stack ${name}`);
    }
    expect(second.combined).toContain("Profile Summary (2 tests)");
    expect(second.combined).toContain("a.spec.ts > a runs on its own pool stack");
    expect(second.combined).toContain("b.spec.ts > b runs on its own pool stack");
    expect(second.combined).toContain("inspect");
    expect(await Promise.all(memberNames(project).map(listProjectContainers))).toEqual(idsBefore);
  });

  test("an unusable member stops a reuse run, as a single stack does", async ({ scope }) => {
    const project = "vitecompose-e2e-pool-unusable";
    scope.defer(() => cleanUp(project));

    expect((await runPool(project, { FIXTURE_REUSE: "1" })).status).toBe(0);
    const [, second] = memberNames(project);
    await createStackStateStore(join(tmpdir(), "vitecompose", second!)).markUnusable("seed data was lost");

    const result = await runPool(project, { FIXTURE_REUSE: "1" });
    expect(result.status).not.toBe(0);
    expect(result.combined).toContain(`"${second}" is marked unusable: seed data was lost`);
  });

  test("VITECOMPOSE_KEEP_ON_FAILURE keeps only the member whose test failed", async ({ scope }) => {
    const project = "vitecompose-e2e-pool-keep";
    scope.defer(() => cleanUp(project));

    const failed = await runPool(project, { VITECOMPOSE_KEEP_ON_FAILURE: "1", POOL_FAIL_FILE: "b" });
    expect(failed.status).not.toBe(0);
    expect(failed.a && failed.b).toBeTruthy();
    const kept = failed.b!.project;
    const removed = failed.a!.project;

    expect(failed.combined).toContain(`kept stack ${kept}`);
    expect(failed.combined).toContain(`--- stack ${kept}`);
    expect(await listProjectContainers(kept)).not.toEqual([]);
    expect(await listProjectContainers(removed)).toEqual([]);
    expect(await exists(join(tmpdir(), "vitecompose", removed))).toBe(false);

    // The next fresh run replaces the kept member and removes everything afterward.
    const next = await runPool(project);
    expect(next.status, next.combined).toBe(0);
    expect(next.combined).toContain(`replacing Compose stack ${kept}`);
    for (const name of memberNames(project)) {
      expect(await listProjectContainers(name)).toEqual([]);
    }
  });

  test("an interrupted run removes every fresh member in the background", async ({ scope }) => {
    const project = "vitecompose-e2e-pool-signal";
    scope.defer(() => cleanUp(project));
    const reportDir = await mkdtemp(join(tmpdir(), "vitecompose-pool-report-"));
    scope.defer(() => rm(reportDir, { recursive: true, force: true }));

    // Only one file runs, so it waits at the fixture's barrier until the run is interrupted.
    const child = spawn(vitestBin, ["run", "--config", "vitest.config.ts", "a.spec.ts"], {
      cwd: poolFixtureDir,
      env: { ...process.env, VITECOMPOSE_PROJECT: project, POOL_REPORT_DIR: reportDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(child, "exit");
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    scope.defer(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    });

    const readyDeadline = Date.now() + 120_000;
    while (!memberNames(project).every((name) => output.includes(`stack ${name} ready`))) {
      if (Date.now() > readyDeadline || child.exitCode !== null) throw new Error(`pool never became ready:\n${output}`);
      await delay(200);
    }
    for (const name of memberNames(project)) {
      expect(await listProjectContainers(name)).not.toEqual([]);
    }

    child.kill("SIGINT");
    await exited;
    for (const name of memberNames(project)) {
      expect(output).toContain(`interrupted, tearing down Compose stack ${name} in the background`);
    }

    const goneDeadline = Date.now() + 60_000;
    for (const name of memberNames(project)) {
      while ((await listProjectContainers(name)).length > 0 || (await exists(join(tmpdir(), "vitecompose", name)))) {
        if (Date.now() > goneDeadline) throw new Error(`${name} was not removed after the interrupt`);
        await delay(500);
      }
    }
  });
});
