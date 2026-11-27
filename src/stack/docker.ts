import { spawn } from "node:child_process";

import { composeBaseArgs, type ComposeTarget } from "../core/compose.ts";
import { runChecked } from "../core/process.ts";
import type { ManagedLifecycle } from "./lock.ts";

export const MANAGED_LABEL = "com.vitecompose.managed";
export const LIFECYCLE_LABEL = "com.vitecompose.lifecycle";

export type ExistingDockerProject = {
  name: string;
  /** Undefined when any container lacks vitecompose ownership labels. */
  lifecycle: ManagedLifecycle | undefined;
  containerCount: number;
};

const DOCKER_TIMEOUT_MS = 30_000;

const parseLabelsString = (raw: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const idx = pair.indexOf("=");
    if (idx > 0) {
      out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
    }
  }
  return out;
};

/**
 * Inspects Docker for containers belonging to `projectName`.
 * Returns `null` if no containers exist. If any container lacks vitecompose's ownership label,
 * `lifecycle` is `undefined` so `decideExistingStack` refuses to touch it.
 */
export const findExistingProject = async (projectName: string): Promise<ExistingDockerProject | null> => {
  const { stdout } = await runChecked(
    "docker",
    ["ps", "-a", "--filter", `label=com.docker.compose.project=${projectName}`, "--format", "{{.Labels}}"],
    { timeoutMs: DOCKER_TIMEOUT_MS }
  );

  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return null;
  }

  let detectedLifecycle: ManagedLifecycle | undefined;
  for (const line of lines) {
    const labels = parseLabelsString(line);
    if (labels[MANAGED_LABEL] !== "true") {
      return { name: projectName, lifecycle: undefined, containerCount: lines.length };
    }
    const lifecycle = labels[LIFECYCLE_LABEL];
    if (lifecycle !== "reuse" && lifecycle !== "fresh") {
      return { name: projectName, lifecycle: undefined, containerCount: lines.length };
    }
    if (detectedLifecycle && detectedLifecycle !== lifecycle) {
      return { name: projectName, lifecycle: undefined, containerCount: lines.length };
    }
    detectedLifecycle = lifecycle;
  }

  return { name: projectName, lifecycle: detectedLifecycle, containerCount: lines.length };
};

/** Lists every service declared in the given Compose file(s), including services under profiles. */
export const listComposeServices = async (
  composeFiles: readonly string[],
  cwd: string,
  envFile?: string
): Promise<string[]> => {
  const args = ["compose"];
  for (const file of composeFiles) {
    args.push("--file", file);
  }
  if (envFile) {
    args.push("--env-file", envFile);
  }
  args.push("--profile", "*", "config", "--services");
  const { stdout } = await runChecked("docker", args, { cwd, timeoutMs: DOCKER_TIMEOUT_MS });
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
};

/** Generates a Compose override YAML that stamps every declared service with vitecompose ownership labels. */
export const buildOwnershipOverrideYaml = (services: readonly string[], lifecycle: ManagedLifecycle): string => {
  if (services.length === 0) {
    return "services: {}\n";
  }
  const lines = ["services:"];
  for (const service of services) {
    lines.push(`  ${JSON.stringify(service)}:`);
    lines.push("    labels:");
    lines.push(`      ${MANAGED_LABEL}: "true"`);
    lines.push(`      ${LIFECYCLE_LABEL}: "${lifecycle}"`);
  }
  return `${lines.join("\n")}\n`;
};

/**
 * Tears down a fresh project in a detached background process when Vitest is interrupted by SIGINT/SIGTERM,
 * because Vitest does not wait for async global teardown on signals.
 */
export const deleteProjectDetached = (target: ComposeTarget, stateDir: string): void => {
  const downArgs = [...composeBaseArgs(target), "--profile", "*", "down", "--volumes", "--remove-orphans"];
  const script = `docker ${downArgs.map((arg) => JSON.stringify(arg)).join(" ")} >/dev/null 2>&1; rm -rf ${JSON.stringify(stateDir)}`;
  const child = spawn("sh", ["-c", script], {
    cwd: target.cwd,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
};
