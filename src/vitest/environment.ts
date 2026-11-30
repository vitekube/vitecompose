import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import type { ComposeClient, ComposeTarget } from "../core/compose.ts";
import { formatDuration } from "../core/duration.ts";
import { runChecked } from "../core/process.ts";
import { fingerprintFiles, hashParts, planStages, validateStages } from "../stack/environment-plan.ts";
import type { StackStateStore } from "../stack/state.ts";

export type ImageSpec = {
  name: string;
  /** Defaults to `local`. Compose services then point at this same image reference. */
  tag?: string;
  dockerfile: string;
  context: string;
  /** Optional `--target` stage for multi-stage Dockerfiles. */
  target?: string;
  buildArgs?: Record<string, string>;
};

export type StageContext = {
  compose: ComposeClient;
  target: ComposeTarget;
  rootDir: string;
};

export type StageSpec = {
  name: string;
  /** Stages this one needs. They must be declared earlier, and when one runs, this one does too. */
  dependsOn?: readonly string[];
  /** Images this stage deploys. A changed image reruns the stage and recreates its services. */
  images?: readonly string[];
  /** Files or globs that `run` reads, relative to `rootDir`. Compose files are tracked automatically. */
  inputs?: readonly string[];
  /** Compose services to start in this stage. */
  services?: readonly string[];
  /** Compose profiles enabled when starting `services`. */
  profiles?: readonly string[];
  /** Services that must report running/healthy after starting. Defaults to `services`. */
  waitFor?: readonly string[];
  /** Build services using Compose's own `build:` blocks when running this stage. */
  build?: boolean;
  /** For anything a declaration cannot express (migrations, seeding, etc.). Runs last in the stage. */
  run?: (context: StageContext) => Promise<void>;
};

export type EnvironmentSpec = {
  /** The base of every path here, relative to Vitest's root. Defaults to Vitest's root. */
  rootDir?: string;
  images?: readonly ImageSpec[];
  stages: readonly StageSpec[];
};

const defaultLog = (message: string): void => console.log(`[vitecompose] ${message}`);
const elapsed = (startedAt: number): string => formatDuration(Date.now() - startedAt);

const BUILD_TIMEOUT_MS = 900_000;
const INSPECT_TIMEOUT_MS = 60_000;
const WAIT_TIMEOUT_MS = 180_000;

const imageRef = ({ name, tag = "local" }: ImageSpec): string => `${name}:${tag}`;

/** Always asks Docker, because its layer cache is the only exact answer to whether an image changed. */
const buildImage = async (image: ImageSpec, rootDir: string, log: (message: string) => void): Promise<string> => {
  const startedAt = Date.now();
  const ref = imageRef(image);
  const args = ["build", "--file", resolve(rootDir, image.dockerfile), "--tag", ref];
  if (image.target) {
    args.push("--target", image.target);
  }
  for (const [key, value] of Object.entries(image.buildArgs ?? {})) {
    args.push("--build-arg", `${key}=${value}`);
  }
  args.push(resolve(rootDir, image.context));

  await runChecked("docker", args, { cwd: rootDir, timeoutMs: BUILD_TIMEOUT_MS });
  // Hash layer digests + image config rather than `.Id`, because BuildKit can bump `.Created` on cached builds.
  const { stdout } = await runChecked(
    "docker",
    ["image", "inspect", "--format", "{{json .RootFS.Layers}}|{{json .Config}}", ref],
    { timeoutMs: INSPECT_TIMEOUT_MS }
  );
  log(`image ${ref} checked in ${elapsed(startedAt)}`);
  return hashParts([stdout.trim()]);
};

const runStage = async (stage: StageSpec, context: StageContext, forceRecreate: boolean): Promise<void> => {
  const { compose } = context;
  if (stage.services && stage.services.length > 0) {
    await compose.up({
      services: stage.services,
      profiles: stage.profiles,
      build: stage.build,
      forceRecreate,
    });
  }
  const waitTargets = stage.waitFor ?? stage.services ?? [];
  if (waitTargets.length > 0) {
    await compose.waitForHealthy(waitTargets, { timeoutMs: WAIT_TIMEOUT_MS });
  }
  await stage.run?.(context);
};

const hashComposeFiles = (rootDir: string, files: readonly string[]): string[] =>
  files
    .toSorted()
    .map((file) => `${relative(rootDir, file)}:${createHash("sha256").update(readFileSync(file)).digest("hex")}`);

const stageFingerprint = (
  stage: StageSpec,
  rootDir: string,
  userComposeFiles: readonly string[],
  imageIds: Readonly<Record<string, string>>
): string => {
  const shape = {
    services: stage.services ?? [],
    profiles: stage.profiles ?? [],
    waitFor: stage.waitFor ?? [],
    build: Boolean(stage.build),
  };
  return hashParts([
    JSON.stringify(shape),
    ...(stage.images ?? []).map((name) => `${name}:${imageIds[name]}`),
    ...fingerprintFiles(rootDir, stage.inputs ?? []),
    ...(stage.services && stage.services.length > 0 ? hashComposeFiles(rootDir, userComposeFiles) : []),
  ]);
};

const resolveRootDir = (spec: EnvironmentSpec, vitestRoot: string): string => resolve(vitestRoot, spec.rootDir ?? ".");

/** Builds every declared image once and returns its content hash. A pool shares these across its stacks. */
export const buildEnvironmentImages = async (
  spec: EnvironmentSpec,
  vitestRoot: string,
  log: (message: string) => void = defaultLog
): Promise<Record<string, string>> => {
  const rootDir = resolveRootDir(spec, vitestRoot);
  const images = spec.images ?? [];
  validateStages(
    spec.stages,
    images.map((image) => image.name)
  );
  const built = await Promise.all(
    images.map(async (image) => [image.name, await buildImage(image, rootDir, log)] as const)
  );
  return Object.fromEntries(built);
};

/** Brings the Compose stack to the declared state, doing only the work that the declaration's inputs call for. */
export const prepareEnvironment = async (
  spec: EnvironmentSpec,
  input: {
    vitestRoot: string;
    compose: ComposeClient;
    target: ComposeTarget;
    userComposeFiles: readonly string[];
    store: StackStateStore;
    /** Image hashes from `buildEnvironmentImages`. Built here when omitted. */
    imageIds?: Readonly<Record<string, string>>;
    log?: (message: string) => void;
  }
): Promise<void> => {
  const { compose, target, userComposeFiles, store } = input;
  const log = input.log ?? defaultLog;
  const rootDir = resolveRootDir(spec, input.vitestRoot);
  const images = spec.images ?? [];
  validateStages(
    spec.stages,
    images.map((image) => image.name)
  );
  const force = process.env.VITECOMPOSE_REBUILD === "1";

  const startedAt = Date.now();
  const imageIds = input.imageIds ?? (await buildEnvironmentImages(spec, input.vitestRoot, log));
  const built = images.map((image) => [image, imageIds[image.name]!] as const);

  const recorded = await store.readEnvironment();
  for (const [image, id] of built) {
    if (force || recorded.images[image.name] !== id) {
      await store.recordImage(image.name, id);
    }
  }

  const existingContainers = await compose.ps({ all: true });
  const existingServices = new Set(existingContainers.map((container) => container.service));
  const runningServices = new Set(
    existingContainers.filter((container) => container.state === "running").map((container) => container.service)
  );

  // If a stage's container was removed outside vitecompose, treat the stage as unrecorded so it and its dependents rerun.
  const recordedStages = { ...recorded.stages };
  for (const stage of spec.stages) {
    if ((stage.services ?? []).some((service) => !existingServices.has(service))) {
      delete recordedStages[stage.name];
    }
  }

  const fingerprints = Object.fromEntries(
    spec.stages.map((stage) => [stage.name, stageFingerprint(stage, rootDir, userComposeFiles, imageIds)])
  );
  const decisions = planStages(spec.stages, fingerprints, recordedStages, { force });

  // Cleared before anything runs. Otherwise a stage failing after its dependency changed would look current next time.
  for (const decision of decisions) {
    if (decision.run) await store.recordStage(decision.name, undefined);
  }

  const context: StageContext = { compose, target, rootDir };
  for (const [index, stage] of spec.stages.entries()) {
    const decision = decisions[index]!;
    if (!decision.run) {
      const missingServices = (stage.services ?? []).filter((service) => !runningServices.has(service));
      if (missingServices.length > 0) {
        log(`stage ${stage.name}: restarting stopped services (${missingServices.join(", ")})`);
        await compose.up({ services: missingServices, profiles: stage.profiles });
        const waitTargets = stage.waitFor ?? missingServices;
        if (waitTargets.length > 0) {
          await compose.waitForHealthy(waitTargets, { timeoutMs: WAIT_TIMEOUT_MS });
        }
        for (const service of missingServices) runningServices.add(service);
      } else {
        log(`stage ${stage.name}: skipped, ${decision.reason}`);
      }
      continue;
    }

    log(`stage ${stage.name}: running, because ${decision.reason}`);
    const stageStartedAt = Date.now();
    await runStage(stage, context, true);
    for (const service of stage.services ?? []) runningServices.add(service);
    await store.recordStage(stage.name, fingerprints[stage.name]);
    log(`stage ${stage.name}: done in ${elapsed(stageStartedAt)}`);
  }
  log(`environment ready in ${elapsed(startedAt)}`);
};
