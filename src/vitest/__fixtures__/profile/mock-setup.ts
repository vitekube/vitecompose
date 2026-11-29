import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

import { createStackStateStore } from "../../../stack/state.ts";
import "../../provided.ts";

export default async function mockGlobalSetup(project: TestProject): Promise<() => Promise<void>> {
  const stateDir = await mkdtemp(join(tmpdir(), "vitecompose-profile-fixture-"));
  await createStackStateStore(stateDir).initialize("vitecompose", "fresh");
  project.provide("vitecomposeRoot", project.config.root);
  project.provide("vitecomposeStateDir", stateDir);
  project.provide("vitecomposeTarget", {
    projectName: "profile-fixture",
    composeFiles: [],
    cwd: project.config.root,
  });
  return async () => {
    await rm(stateDir, { recursive: true, force: true });
  };
}
